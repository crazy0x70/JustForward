package main

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"strconv"
	"strings"
	"time"
)

type proxyProtocolInfo struct {
	SourceIP   string
	DestIP     string
	SourcePort int
	DestPort   int
}

func proxyProtocolInfoFromConn(conn net.Conn) proxyProtocolInfo {
	info := proxyProtocolInfo{}
	if addr, ok := conn.RemoteAddr().(*net.TCPAddr); ok {
		info.SourceIP = addr.IP.String()
		info.SourcePort = addr.Port
	}
	if addr, ok := conn.LocalAddr().(*net.TCPAddr); ok {
		info.DestIP = addr.IP.String()
		info.DestPort = addr.Port
	}
	return info
}

func consumeProxyProtocolV1(data []byte) (proxyProtocolInfo, []byte, bool, error) {
	if !bytes.HasPrefix(data, []byte("PROXY ")) {
		return proxyProtocolInfo{}, data, false, nil
	}
	end := bytes.Index(data, []byte("\r\n"))
	if end < 0 {
		return proxyProtocolInfo{}, nil, false, errors.New("incomplete proxy protocol header")
	}
	line := string(data[:end])
	parts := strings.Fields(line)
	if len(parts) < 2 || parts[0] != "PROXY" {
		return proxyProtocolInfo{}, nil, false, errors.New("invalid proxy protocol header")
	}
	if parts[1] == "UNKNOWN" {
		return proxyProtocolInfo{}, data[end+2:], true, nil
	}
	if len(parts) != 6 || (parts[1] != "TCP4" && parts[1] != "TCP6") {
		return proxyProtocolInfo{}, nil, false, errors.New("unsupported proxy protocol header")
	}
	sourcePort, err := strconv.Atoi(parts[4])
	if err != nil || sourcePort < 0 || sourcePort > 65535 {
		return proxyProtocolInfo{}, nil, false, errors.New("invalid proxy protocol source port")
	}
	destPort, err := strconv.Atoi(parts[5])
	if err != nil || destPort < 0 || destPort > 65535 {
		return proxyProtocolInfo{}, nil, false, errors.New("invalid proxy protocol destination port")
	}
	return proxyProtocolInfo{
		SourceIP:   parts[2],
		DestIP:     parts[3],
		SourcePort: sourcePort,
		DestPort:   destPort,
	}, data[end+2:], true, nil
}

func consumeProxyProtocolV1FromConn(conn net.Conn, data []byte, timeout time.Duration) (proxyProtocolInfo, []byte, bool, error) {
	buf := append([]byte(nil), data...)
	var deadline time.Time
	if timeout > 0 {
		deadline = time.Now().Add(timeout)
	}
	for len(buf) > 0 && len(buf) < 108 && (bytes.HasPrefix(buf, []byte("PROXY ")) || bytes.HasPrefix([]byte("PROXY "), buf)) && bytes.Index(buf, []byte("\r\n")) < 0 {
		more, err := readProxyProtocolMore(conn, deadline, 108-len(buf))
		if len(more) > 0 {
			buf = append(buf, more...)
		}
		if err != nil {
			if bytes.HasPrefix(buf, []byte("PROXY ")) && bytes.Index(buf, []byte("\r\n")) >= 0 {
				break
			}
			if len(buf) > 0 && (bytes.HasPrefix(buf, []byte("PROXY ")) || bytes.HasPrefix([]byte("PROXY "), buf)) {
				return proxyProtocolInfo{}, nil, false, err
			}
			break
		}
		if len(more) == 0 {
			break
		}
	}
	return consumeProxyProtocolV1(buf)
}

var proxyProtocolV2Signature = []byte{0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a}

func normalizeProxyProtocolVersion(version int) int {
	if version == 2 {
		return 2
	}
	return 1
}

func consumeProxyProtocol(data []byte) (proxyProtocolInfo, []byte, bool, error) {
	if bytes.HasPrefix(data, []byte("PROXY ")) {
		return consumeProxyProtocolV1(data)
	}
	if bytes.HasPrefix(data, proxyProtocolV2Signature) {
		return consumeProxyProtocolV2(data)
	}
	if len(data) > 0 && len(data) < len(proxyProtocolV2Signature) && bytes.HasPrefix(proxyProtocolV2Signature, data) {
		return proxyProtocolInfo{}, nil, false, errors.New("incomplete proxy protocol v2 header")
	}
	return proxyProtocolInfo{}, data, false, nil
}

func matchesProxyProtocolV2Prefix(buf []byte) bool {
	return bytes.HasPrefix(buf, proxyProtocolV2Signature) || bytes.HasPrefix(proxyProtocolV2Signature, buf)
}

func consumeProxyProtocolFromConn(conn net.Conn, data []byte, timeout time.Duration) (proxyProtocolInfo, []byte, bool, error) {
	buf := append([]byte(nil), data...)
	if len(buf) == 0 {
		return consumeProxyProtocol(buf)
	}
	if bytes.HasPrefix(buf, []byte("PROXY ")) || bytes.HasPrefix([]byte("PROXY "), buf) {
		return consumeProxyProtocolV1FromConn(conn, buf, timeout)
	}
	if matchesProxyProtocolV2Prefix(buf) {
		var deadline time.Time
		if timeout > 0 {
			deadline = time.Now().Add(timeout)
		}
		readUntil := func(target int, checkPrefix bool, incompleteMsg string) error {
			for len(buf) < target {
				more, err := readProxyProtocolMore(conn, deadline, target-len(buf))
				if len(more) > 0 {
					buf = append(buf, more...)
				}
				if checkPrefix && !matchesProxyProtocolV2Prefix(buf) {
					return nil
				}
				if len(buf) >= target && errors.Is(err, io.EOF) {
					return nil
				}
				if err != nil {
					return err
				}
				if len(more) == 0 {
					return errors.New(incompleteMsg)
				}
			}
			return nil
		}
		if err := readUntil(16, true, "incomplete proxy protocol v2 header"); err != nil {
			return proxyProtocolInfo{}, nil, false, err
		}
		if len(buf) >= 16 && bytes.HasPrefix(buf, proxyProtocolV2Signature) {
			if buf[12]>>4 != 0x2 {
				return consumeProxyProtocol(buf)
			}
			need := 16 + int(binary.BigEndian.Uint16(buf[14:16]))
			if err := readUntil(need, false, "incomplete proxy protocol v2 payload"); err != nil {
				return proxyProtocolInfo{}, nil, false, err
			}
		}
	}
	return consumeProxyProtocol(buf)
}

func readProxyProtocolMore(conn net.Conn, deadline time.Time, limit int) ([]byte, error) {
	if limit <= 0 {
		return nil, nil
	}
	if !deadline.IsZero() {
		_ = conn.SetReadDeadline(deadline)
		defer func() { _ = conn.SetReadDeadline(time.Time{}) }()
	}
	tmp := make([]byte, limit)
	n, err := conn.Read(tmp)
	if n > 0 {
		return tmp[:n], err
	}
	return nil, err
}

func consumeProxyProtocolV2(data []byte) (proxyProtocolInfo, []byte, bool, error) {
	if !bytes.HasPrefix(data, proxyProtocolV2Signature) {
		return proxyProtocolInfo{}, data, false, nil
	}
	if len(data) < 16 {
		return proxyProtocolInfo{}, nil, false, errors.New("incomplete proxy protocol v2 header")
	}
	versionCommand := data[12]
	if versionCommand>>4 != 0x2 {
		return proxyProtocolInfo{}, nil, false, errors.New("invalid proxy protocol v2 version")
	}
	command := versionCommand & 0x0f
	familyProtocol := data[13]
	length := int(binary.BigEndian.Uint16(data[14:16]))
	if len(data) < 16+length {
		return proxyProtocolInfo{}, nil, false, errors.New("incomplete proxy protocol v2 payload")
	}
	payload := data[16 : 16+length]
	remaining := data[16+length:]
	if command == 0x0 {
		return proxyProtocolInfo{}, remaining, true, nil
	}
	if command != 0x1 {
		return proxyProtocolInfo{}, nil, false, errors.New("unsupported proxy protocol v2 command")
	}
	switch familyProtocol {
	case 0x11:
		if len(payload) < 12 {
			return proxyProtocolInfo{}, nil, false, errors.New("invalid proxy protocol v2 tcp4 payload")
		}
		return proxyProtocolInfo{SourceIP: net.IP(payload[0:4]).String(), DestIP: net.IP(payload[4:8]).String(), SourcePort: int(binary.BigEndian.Uint16(payload[8:10])), DestPort: int(binary.BigEndian.Uint16(payload[10:12]))}, remaining, true, nil
	case 0x21:
		if len(payload) < 36 {
			return proxyProtocolInfo{}, nil, false, errors.New("invalid proxy protocol v2 tcp6 payload")
		}
		return proxyProtocolInfo{SourceIP: net.IP(payload[0:16]).String(), DestIP: net.IP(payload[16:32]).String(), SourcePort: int(binary.BigEndian.Uint16(payload[32:34])), DestPort: int(binary.BigEndian.Uint16(payload[34:36]))}, remaining, true, nil
	case 0x00:
		return proxyProtocolInfo{}, remaining, true, nil
	default:
		return proxyProtocolInfo{}, nil, false, errors.New("unsupported proxy protocol v2 address family")
	}
}

func buildProxyProtocol(version int, info proxyProtocolInfo, fallbackSource net.Addr, targetLocal net.Addr, targetRemote net.Addr) []byte {
	if normalizeProxyProtocolVersion(version) == 2 {
		return buildProxyProtocolV2(info, fallbackSource, targetLocal, targetRemote)
	}
	return []byte(buildProxyProtocolV1(info, fallbackSource, targetLocal, targetRemote))
}

func buildProxyProtocolV2Frame(familyProto byte, srcBytes, dstBytes []byte, sourcePort, destPort int) []byte {
	addrLen := len(srcBytes) + len(dstBytes)
	buf := make([]byte, 16+addrLen+4)
	copy(buf, proxyProtocolV2Signature)
	buf[12], buf[13] = 0x21, familyProto
	binary.BigEndian.PutUint16(buf[14:16], uint16(addrLen+4))
	copy(buf[16:16+len(srcBytes)], srcBytes)
	copy(buf[16+len(srcBytes):16+addrLen], dstBytes)
	binary.BigEndian.PutUint16(buf[16+addrLen:18+addrLen], uint16(sourcePort))
	binary.BigEndian.PutUint16(buf[18+addrLen:20+addrLen], uint16(destPort))
	return buf
}

func buildProxyProtocolV2(info proxyProtocolInfo, fallbackSource net.Addr, targetLocal net.Addr, targetRemote net.Addr) []byte {
	sourceIP, destIP, sourcePort, destPort := proxyProtocolEndpointValues(info, fallbackSource, targetLocal, targetRemote)
	src, dst := net.ParseIP(sourceIP), net.ParseIP(destIP)
	if src == nil || (destIP != "" && dst == nil) || sourcePort <= 0 || destPort <= 0 {
		return buildProxyProtocolV2Local()
	}
	if src4 := src.To4(); src4 != nil && (dst == nil || dst.To4() != nil) {
		dst4 := net.IPv4(127, 0, 0, 1).To4()
		if dst != nil && dst.To4() != nil {
			dst4 = dst.To4()
		}
		return buildProxyProtocolV2Frame(0x11, src4, dst4, sourcePort, destPort)
	}
	src16 := src.To16()
	if src16 == nil {
		return buildProxyProtocolV2Local()
	}
	dst16 := net.IPv6loopback.To16()
	if dst != nil && dst.To16() != nil {
		dst16 = dst.To16()
	}
	return buildProxyProtocolV2Frame(0x21, src16, dst16, sourcePort, destPort)
}

func buildProxyProtocolV2Local() []byte {
	buf := make([]byte, 16)
	copy(buf, proxyProtocolV2Signature)
	buf[12] = 0x20
	buf[13] = 0x00
	return buf
}

func proxyProtocolEndpointValues(info proxyProtocolInfo, fallbackSource net.Addr, targetLocal net.Addr, targetRemote net.Addr) (string, string, int, int) {
	sourceIP := strings.TrimSpace(info.SourceIP)
	destIP := strings.TrimSpace(info.DestIP)
	sourcePort := info.SourcePort
	destPort := info.DestPort
	if sourceIP == "" {
		if addr, ok := fallbackSource.(*net.TCPAddr); ok {
			sourceIP = addr.IP.String()
			sourcePort = addr.Port
		}
	}
	if destIP == "" {
		if addr, ok := targetRemote.(*net.TCPAddr); ok {
			destIP = addr.IP.String()
			destPort = addr.Port
		}
	}
	if destPort <= 0 {
		if addr, ok := targetRemote.(*net.TCPAddr); ok {
			destPort = addr.Port
		}
	}
	if sourcePort <= 0 {
		if addr, ok := fallbackSource.(*net.TCPAddr); ok {
			sourcePort = addr.Port
		}
	}
	if destIP == "" {
		if addr, ok := targetLocal.(*net.TCPAddr); ok {
			destIP = addr.IP.String()
		}
	}
	return sourceIP, destIP, sourcePort, destPort
}
func buildProxyProtocolV1(info proxyProtocolInfo, fallbackSource net.Addr, targetLocal net.Addr, targetRemote net.Addr) string {
	sourceIP, destIP, sourcePort, destPort := proxyProtocolEndpointValues(info, fallbackSource, targetLocal, targetRemote)
	src := net.ParseIP(sourceIP)
	dst := net.ParseIP(destIP)
	if src == nil || (destIP != "" && dst == nil) || sourcePort <= 0 || destPort <= 0 {
		return "PROXY UNKNOWN\r\n"
	}
	if src4 := src.To4(); src4 != nil && (dst == nil || dst.To4() != nil) {
		dstStr := "127.0.0.1"
		if dst != nil {
			if dst4 := dst.To4(); dst4 != nil {
				dstStr = dst4.String()
			}
		}
		return fmt.Sprintf("PROXY TCP4 %s %s %d %d\r\n", src4.String(), dstStr, sourcePort, destPort)
	}
	src16 := src.To16()
	if src16 == nil {
		return "PROXY UNKNOWN\r\n"
	}
	srcStr := src16.String()
	if src4 := src.To4(); src4 != nil {
		srcStr = "::ffff:" + src4.String()
	}
	dstStr := "::1"
	if dst != nil {
		if dst4 := dst.To4(); dst4 != nil {
			dstStr = "::ffff:" + dst4.String()
		} else if dst16 := dst.To16(); dst16 != nil {
			dstStr = dst16.String()
		}
	}
	return fmt.Sprintf("PROXY TCP6 %s %s %d %d\r\n", srcStr, dstStr, sourcePort, destPort)
}
