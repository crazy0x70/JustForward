package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

var (
	reportLookingGlassProgressFn = reportLookingGlassProgress
	reportIperf3ResultFn         = reportIperf3Result
	iperf3Command                = func(port int) *exec.Cmd {
		return exec.Command("iperf3", "-s", "-p", strconv.Itoa(port))
	}
)

func postDiagnosticReport(cfg Config, path, errKey string, result any, failLog string) {
	if err := post(cfg, path, map[string]any{"result": result}, &map[string]any{}); err != nil {
		if isTransientAgentCommError(err) {
			logAgentCommError(errKey, err)
		} else {
			logf("%s: %v", failLog, err)
		}
	}
}

func handleLookingGlassTask(cfg Config, task lookingGlassTask) {
	result := runLookingGlassTask(cfg, task)
	postDiagnosticReport(cfg, "/api/agent/looking-glass-result", "looking-glass-result", result,
		fmt.Sprintf("looking glass result report failed task=%s method=%s target=%s", task.TaskID, task.Method, task.ResolvedAddress))
}

func reportLookingGlassProgress(cfg Config, result lookingGlassResult) {
	postDiagnosticReport(cfg, "/api/agent/looking-glass-progress", "looking-glass-progress", result,
		fmt.Sprintf("looking glass progress report failed task=%s method=%s target=%s", result.TaskID, result.Method, result.ResolvedAddress))
}

func handleIperf3Task(cfg Config, task iperf3Task) {
	result := runIperf3Task(cfg, task)
	postDiagnosticReport(cfg, "/api/agent/iperf3-result", "iperf3-result", result,
		fmt.Sprintf("iperf3 result report failed task=%s op=%s port=%d", task.TaskID, task.Op, task.Port))
}

func reportIperf3Result(cfg Config, result iperf3Result) {
	if result.UpdatedAt == "" {
		result.UpdatedAt = time.Now().Format(time.RFC3339Nano)
	}
	postDiagnosticReport(cfg, "/api/agent/iperf3-result", "iperf3-status", result,
		fmt.Sprintf("iperf3 status report failed task=%s op=%s port=%d", result.TaskID, result.Op, result.Port))
}

func iperf3ErrorResult(task iperf3Task, port int, output, errText string) iperf3Result {
	return iperf3Result{
		TaskID: task.TaskID, Op: task.Op, Port: port, Status: "error",
		Output: output, Error: errText, UpdatedAt: time.Now().Format(time.RFC3339Nano),
	}
}

func runIperf3Task(cfg Config, task iperf3Task) iperf3Result {
	port := task.Port
	if port < 0 || port > 65535 {
		return iperf3ErrorResult(task, port, "iperf3 端口必须在 1-65535 之间", "invalid iperf3 port")
	}
	if task.Op == "stop" {
		return iperf3Result{
			TaskID: task.TaskID, Op: task.Op, Port: port, Status: "stopped",
			Output: stopIperf3Server("用户从面板停止 iperf3 服务端"), UpdatedAt: time.Now().Format(time.RFC3339Nano),
		}
	}
	if port == 0 {
		selectedPort, err := pickAvailableIperf3Port()
		if err != nil {
			msg := fmt.Sprintf("Agent 无法自动分配 iperf3 监听端口：%v", err)
			return iperf3ErrorResult(task, port, msg, msg)
		}
		port = selectedPort
	}
	if _, err := exec.LookPath("iperf3"); err != nil {
		msg := missingNetworkToolMessage("iperf3")
		return iperf3ErrorResult(task, port, msg, msg)
	}
	return startIperf3Server(cfg, task, port)
}

func startIperf3Server(cfg Config, task iperf3Task, port int) iperf3Result {
	iperf3Mu.Lock()
	for {
		if iperf3Closed || agentShuttingDown.Load() {
			iperf3Mu.Unlock()
			return iperf3StartError(task, port, errors.New("agent is shutting down"))
		}
		if iperf3Server == nil {
			break
		}
		old := iperf3Server
		iperf3Server = nil
		old.stopLocked("启动新的 iperf3 服务端，已停止旧实例")
		iperf3Mu.Unlock()
		old.waitExited(3 * time.Second)
		iperf3Mu.Lock()
	}
	if err := checkIperf3PortAvailable(port); err != nil {
		iperf3Mu.Unlock()
		msg := formatIperf3PortError(port, err)
		return iperf3ErrorResult(task, port, msg, msg)
	}
	cmd := iperf3Command(port)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		iperf3Mu.Unlock()
		return iperf3StartError(task, port, err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		iperf3Mu.Unlock()
		return iperf3StartError(task, port, err)
	}
	if err := cmd.Start(); err != nil {
		iperf3Mu.Unlock()
		return iperf3StartError(task, port, err)
	}
	startedAt := time.Now()
	process := &iperf3Process{
		taskID:    task.TaskID,
		port:      port,
		cfg:       cfg,
		cmd:       cmd,
		startedAt: startedAt,
		output:    "iperf3 服务端已启动，等待客户端连接...",
		done:      make(chan struct{}),
		exited:    make(chan struct{}),
	}
	process.lastActivity.Store(startedAt.UnixNano())
	iperf3Server = process
	iperf3Mu.Unlock()

	var wg sync.WaitGroup
	wg.Add(2)
	go process.readPipe(stdout, &wg)
	go process.readPipe(stderr, &wg)
	go process.watchIdleTimeout()
	go func() {
		defer process.signalExited()
		wg.Wait()
		err := cmd.Wait()
		process.markExited(err)
	}()

	return iperf3Result{
		TaskID:    task.TaskID,
		Op:        "start",
		Port:      port,
		Status:    "running",
		Output:    process.currentOutput(),
		PID:       cmd.Process.Pid,
		StartedAt: startedAt.Format(time.RFC3339Nano),
		UpdatedAt: time.Now().Format(time.RFC3339Nano),
	}
}

func iperf3StartError(task iperf3Task, port int, err error) iperf3Result {
	msg := fmt.Sprintf("iperf3 服务端启动失败：%v", err)
	if errors.Is(err, exec.ErrNotFound) {
		msg = missingNetworkToolMessage("iperf3")
	}
	return iperf3ErrorResult(task, port, msg, msg)
}

func checkIperf3PortAvailable(port int) error {
	ln, err := net.Listen("tcp", net.JoinHostPort("", strconv.Itoa(port)))
	if err != nil {
		return err
	}
	return ln.Close()
}

func pickAvailableIperf3Port() (int, error) {
	ln, err := net.Listen("tcp", ":0")
	if err != nil {
		return 0, err
	}
	defer ln.Close()
	addr, ok := ln.Addr().(*net.TCPAddr)
	if !ok || addr.Port <= 0 {
		return 0, fmt.Errorf("无法读取自动分配的端口")
	}
	return addr.Port, nil
}

func formatIperf3PortError(port int, err error) string {
	message := strings.ToLower(err.Error())
	if strings.Contains(message, "address already in use") || strings.Contains(message, "only one usage of each socket address") {
		return fmt.Sprintf("iperf3 监听端口 %d 已被占用，请换一个端口，或在服务器上停止占用该端口的进程后重试。", port)
	}
	return fmt.Sprintf("iperf3 监听端口 %d 不可用：%v", port, err)
}

func stopIperf3Server(reason string) string {
	iperf3Mu.Lock()
	if iperf3Server == nil {
		iperf3Mu.Unlock()
		return "iperf3 服务端未在运行"
	}
	old := iperf3Server
	iperf3Server = nil
	output := old.stopLocked(reason)
	iperf3Mu.Unlock()
	old.waitExited(3 * time.Second)
	return output
}

func shutdownIperf3Server(reason string) {
	iperf3Mu.Lock()
	iperf3Closed = true
	srv := iperf3Server
	iperf3Server = nil
	iperf3Mu.Unlock()
	if srv != nil {
		srv.stopLocked(reason)
		srv.waitExited(3 * time.Second)
	}
}

func finishLookingGlassError(result lookingGlassResult, started time.Time, msg string) lookingGlassResult {
	code := 1
	result.ExitCode, result.Error, result.Output = &code, msg, msg
	result.DurationMs, result.FinishedAt = int(time.Since(started).Milliseconds()), time.Now().Format(time.RFC3339Nano)
	return result
}

func runLookingGlassTask(cfg Config, task lookingGlassTask) lookingGlassResult {
	started := time.Now()
	result := lookingGlassResult{
		TaskID: task.TaskID, Method: task.Method, Target: task.Target,
		ResolvedAddress: task.ResolvedAddress, ResolvedAddresses: task.ResolvedAddresses,
		StartedAt: started.Format(time.RFC3339Nano),
	}
	resolvedHost := strings.TrimSpace(task.ResolvedAddress)
	if net.ParseIP(resolvedHost) == nil {
		return finishLookingGlassError(result, started, "非法的网络测试目标 IP 地址")
	}
	task.ResolvedAddress, result.ResolvedAddress = resolvedHost, resolvedHost
	if task.Method == "tcp" {
		port := task.Port
		if port <= 0 {
			port = 443
		}
		result.Port = port
		addr := net.JoinHostPort(task.ResolvedAddress, strconv.Itoa(port))
		result.Output = fmt.Sprintf("正在测试 TCP %s ...", addr)
		reportLookingGlassProgress(cfg, result)
		execStarted := time.Now()
		latency, ok := tcpLatency(task.ResolvedAddress, port, 10*time.Second)
		result.DurationMs = int(time.Since(execStarted).Milliseconds())
		code := 1
		if ok {
			code = 0
			result.Output = fmt.Sprintf("TCP %s 连接成功\n连接延迟: %d ms", addr, latency)
		} else {
			result.Output = fmt.Sprintf("TCP %s 连接失败或超时\n耗时: %d ms", addr, result.DurationMs)
		}
		result.ExitCode, result.FinishedAt = &code, time.Now().Format(time.RFC3339Nano)
		return result
	}
	result.Output = fmt.Sprintf("Agent 已开始执行 %s 测试\n目标: %s", task.Method, resolvedHost)
	reportLookingGlassProgress(cfg, result)

	command, args, err := lookingGlassCommand(task.Method, task.ResolvedAddress)
	if err != nil {
		return finishLookingGlassError(result, started, err.Error())
	}
	if _, err := exec.LookPath(command); err != nil {
		return finishLookingGlassError(result, started, missingNetworkToolMessage(command))
	}
	base := result
	var progressMu sync.Mutex
	progress := func(output string, durationMs int) {
		progressMu.Lock()
		defer progressMu.Unlock()
		snapshot := base
		snapshot.Output, snapshot.DurationMs = output, durationMs
		reportLookingGlassProgressFn(cfg, snapshot)
	}
	execStarted := time.Now()
	output, exitCode, timedOut := runLookingGlassCommand(command, args, 30*time.Second, progress)
	result.Output = output
	if strings.TrimSpace(result.Output) == "" {
		result.Output = "命令没有返回输出"
	}
	result.ExitCode, result.TimedOut = exitCode, timedOut
	result.DurationMs, result.FinishedAt = int(time.Since(execStarted).Milliseconds()), time.Now().Format(time.RFC3339Nano)
	return result
}

func lookingGlassCommand(method string, host string) (string, []string, error) {
	ip := net.ParseIP(strings.TrimSpace(host))
	if ip == nil {
		return "", nil, fmt.Errorf("非法的网络测试目标 IP 地址")
	}
	safeHost := ip.String()
	ipv6 := strings.HasSuffix(method, "6")
	if ipv6 && ip.To4() != nil {
		return "", nil, fmt.Errorf("IPv6 测试需要合法的 IPv6 地址")
	}
	if !ipv6 && ip.To4() == nil {
		return "", nil, fmt.Errorf("IPv4 测试需要合法的 IPv4 地址")
	}
	switch method {
	case "ping", "ping6":
		return "ping", []string{mapBool(ipv6, "-6", "-4"), "-c", "4", "-W", "3", "--", safeHost}, nil
	case "traceroute", "traceroute6":
		return "traceroute", []string{mapBool(ipv6, "-6", "-4"), "-n", "-m", "20", "-w", "2", "--", safeHost}, nil
	case "mtr", "mtr6":
		return "mtr", []string{mapBool(ipv6, "-6", "-4"), "--report", "--report-cycles", "10", "--no-dns", "--", safeHost}, nil
	default:
		return "", nil, fmt.Errorf("不支持的网络测试方法: %s", method)
	}
}

func missingNetworkToolMessage(tool string) string {
	installHints := map[string][4]string{
		"ping":       {"ping 工具，无法执行 Ping 测试", "iputils-ping", "iputils", "iputils"},
		"traceroute": {"traceroute 工具，无法执行 Traceroute 测试", "traceroute", "traceroute", "traceroute"},
		"mtr":        {"mtr 工具，无法执行 MTR 测试", "mtr-tiny", "mtr", "mtr"},
		"iperf3":     {"iperf3，无法启动 iperf3 服务端测试", "iperf3", "iperf3", "iperf3"},
	}
	if h, ok := installHints[tool]; ok {
		return fmt.Sprintf("Agent 主机缺少 %s。\n请在该 Agent 主机安装后重试：Debian/Ubuntu: apt install %s；RHEL/CentOS: yum install %s；Alpine: apk add %s。", h[0], h[1], h[2], h[3])
	}
	return fmt.Sprintf("Agent 主机缺少 %s 工具，无法执行该网络测试。请在该 Agent 主机安装 %s 后重试。", tool, tool)
}

func runLookingGlassCommand(name string, args []string, timeout time.Duration, onProgress func(string, int)) (string, *int, bool) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	started := time.Now()
	cmd := exec.CommandContext(ctx, name, args...)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		code := 1
		return err.Error(), &code, false
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		code := 1
		return err.Error(), &code, false
	}

	var mu sync.Mutex
	var output strings.Builder
	appendLine := func(line string) {
		mu.Lock()
		defer mu.Unlock()
		if output.Len() >= 32000 {
			return
		}
		if output.Len() > 0 {
			output.WriteByte('\n')
		}
		output.WriteString(line)
		if output.Len() > 32000 {
			text := output.String()
			output.Reset()
			output.WriteString(text[:32000])
			output.WriteString("\n... 输出已截断")
		}
	}
	currentOutput := func() string {
		mu.Lock()
		defer mu.Unlock()
		return strings.TrimSpace(output.String())
	}
	var reportMu sync.Mutex
	report := func(fallback string) {
		if onProgress == nil {
			return
		}
		reportMu.Lock()
		defer reportMu.Unlock()
		text := currentOutput()
		if text == "" {
			text = fallback
		}
		onProgress(text, int(time.Since(started).Milliseconds()))
	}

	if err := cmd.Start(); err != nil {
		code := 1
		if errors.Is(err, exec.ErrNotFound) {
			return missingNetworkToolMessage(name), &code, false
		}
		return fmt.Sprintf("网络测试工具 %s 启动失败：%v", name, err), &code, false
	}

	var wg sync.WaitGroup
	readPipe := func(r io.Reader) {
		defer wg.Done()
		scanner := bufio.NewScanner(r)
		scanner.Buffer(make([]byte, 0, 4096), 1024*1024)
		for scanner.Scan() {
			appendLine(scanner.Text())
			report("命令正在执行，等待输出...")
		}
	}
	wg.Add(2)
	go readPipe(stdout)
	go readPipe(stderr)

	ticker := time.NewTicker(time.Second)
	readDone := make(chan struct{})
	go func() {
		wg.Wait()
		close(readDone)
	}()

	running := true
	for running {
		select {
		case <-ticker.C:
			report(fmt.Sprintf("命令正在执行，已运行 %ds...", int(time.Since(started).Seconds())))
		case <-readDone:
			running = false
		}
	}
	ticker.Stop()
	waitErr := cmd.Wait()

	outputText := currentOutput()
	timedOut := ctx.Err() == context.DeadlineExceeded
	code := 0
	if waitErr != nil {
		code = 1
		if exitErr, ok := waitErr.(*exec.ExitError); ok {
			code = exitErr.ExitCode()
		}
		if strings.TrimSpace(outputText) == "" {
			outputText = waitErr.Error()
		}
	}
	if timedOut && !strings.Contains(outputText, "超时") {
		if outputText != "" {
			outputText += "\n"
		}
		outputText += "命令执行超时"
	}
	report(outputText)
	return strings.TrimSpace(outputText), &code, timedOut
}

func mapBool(ok bool, yes string, no string) string {
	if ok {
		return yes
	}
	return no
}

type lookingGlassTask struct {
	TaskID            string   `json:"taskId"`
	Method            string   `json:"method"`
	Target            string   `json:"target"`
	ResolvedAddress   string   `json:"resolvedAddress"`
	ResolvedAddresses []string `json:"resolvedAddresses"`
	Family            int      `json:"family"`
	Port              int      `json:"port"`
	CreatedAt         string   `json:"createdAt"`
}

type lookingGlassResult struct {
	TaskID            string   `json:"taskId"`
	Method            string   `json:"method"`
	Target            string   `json:"target"`
	Port              int      `json:"port,omitempty"`
	ResolvedAddress   string   `json:"resolvedAddress"`
	ResolvedAddresses []string `json:"resolvedAddresses"`
	Output            string   `json:"output"`
	ExitCode          *int     `json:"exitCode"`
	TimedOut          bool     `json:"timedOut"`
	DurationMs        int      `json:"durationMs"`
	StartedAt         string   `json:"startedAt"`
	FinishedAt        string   `json:"finishedAt"`
	Error             string   `json:"error,omitempty"`
}

type iperf3Task struct {
	TaskID    string `json:"taskId"`
	Op        string `json:"op"`
	Port      int    `json:"port"`
	CreatedAt string `json:"createdAt"`
}

type iperf3Result struct {
	TaskID    string `json:"taskId"`
	Op        string `json:"op"`
	Port      int    `json:"port"`
	Status    string `json:"status"`
	Output    string `json:"output"`
	PID       int    `json:"pid,omitempty"`
	StartedAt string `json:"startedAt,omitempty"`
	UpdatedAt string `json:"updatedAt,omitempty"`
	Error     string `json:"error,omitempty"`
}

type iperf3Process struct {
	taskID       string
	port         int
	cfg          Config
	cmd          *exec.Cmd
	startedAt    time.Time
	outputMu     sync.Mutex
	output       string
	done         chan struct{}
	doneOnce     sync.Once
	exited       chan struct{}
	exitedOnce   sync.Once
	lastActivity atomic.Int64
}

func (p *iperf3Process) signalExited() {
	if p == nil || p.exited == nil {
		return
	}
	p.exitedOnce.Do(func() { close(p.exited) })
}

func (p *iperf3Process) waitExited(timeout time.Duration) {
	if p == nil || p.exited == nil {
		return
	}
	if timeout <= 0 {
		<-p.exited
		return
	}
	waitSignalOrTimeout(p.exited, timeout)
}

func (p *iperf3Process) appendLine(line string) {
	line = strings.TrimSpace(line)
	if line == "" {
		return
	}
	p.lastActivity.Store(time.Now().UnixNano())
	p.outputMu.Lock()
	defer p.outputMu.Unlock()
	if p.output == "" {
		p.output = line
		return
	}
	if len(p.output) > 32000 {
		p.output = p.output[len(p.output)-24000:]
		p.output = "... 输出已截断\n" + p.output
	}
	p.output += "\n" + line
}

func (p *iperf3Process) currentOutput() string {
	p.outputMu.Lock()
	defer p.outputMu.Unlock()
	return strings.TrimSpace(p.output)
}

func (p *iperf3Process) readPipe(r io.Reader, wg *sync.WaitGroup) {
	defer wg.Done()
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 0, 4096), 1024*1024)
	for scanner.Scan() {
		p.appendLine(scanner.Text())
	}
	if err := scanner.Err(); err != nil {
		message := strings.ToLower(err.Error())
		if strings.Contains(message, "file already closed") || strings.Contains(message, "closed pipe") {
			return
		}
		p.appendLine(fmt.Sprintf("读取 iperf3 输出失败：%v", err))
	}
}

func (p *iperf3Process) detachAndReport(status, errText, stopReason string) {
	var result *iperf3Result
	iperf3Mu.Lock()
	if iperf3Server == p {
		if stopReason != "" {
			p.stopLocked(stopReason)
		}
		iperf3Server = nil
		result = &iperf3Result{
			TaskID: p.taskID, Op: "stop", Port: p.port, Status: status,
			Output: p.currentOutput(), StartedAt: p.startedAt.Format(time.RFC3339Nano), Error: errText,
		}
	}
	iperf3Mu.Unlock()
	if result != nil {
		reportIperf3ResultFn(p.cfg, *result)
	}
}

func (p *iperf3Process) watchIdleTimeout() {
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			if time.Since(time.Unix(0, p.lastActivity.Load())) < iperf3IdleTimeout {
				continue
			}
			p.detachAndReport("stopped", "", "3 分钟无客户端测试，已自动停止 iperf3 服务端")
			return
		case <-p.done:
			return
		}
	}
}

func (p *iperf3Process) stopLocked(reason string) string {
	p.appendLine(reason)
	if p.cmd != nil && p.cmd.Process != nil {
		_ = p.cmd.Process.Kill()
	}
	p.doneOnce.Do(func() { close(p.done) })
	return p.currentOutput()
}

func (p *iperf3Process) markExited(err error) {
	status, errText := "stopped", ""
	if err != nil && !strings.Contains(err.Error(), "killed") {
		status, errText = "error", fmt.Sprintf("iperf3 服务端异常退出：%v", err)
		p.appendLine(errText)
	} else {
		p.appendLine("iperf3 服务端已停止")
	}
	p.doneOnce.Do(func() { close(p.done) })
	p.detachAndReport(status, errText, "")
}
