import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Window } from "happy-dom";
import { HardDrivesIcon } from "@phosphor-icons/react";
import { Alert, AlertDescription, AlertTitle } from "./alert";
import { Avatar, AvatarFallback, AvatarImage } from "./avatar";
import { Badge } from "./badge";
import { Button } from "./button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "./card";
import { Checkbox } from "./checkbox";
import { ConfirmDialogProvider } from "./confirm-dialog";
import { HostStatusDot } from "../HostStatusLabel";
import { ContentTransition } from "./content-transition";
import { bindDialogFocusRetention, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "./dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "./dropdown-menu";
import { HelpDetails } from "./help-details";
import { Input } from "./input";
import { Label } from "./label";
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "./popover";
import { Progress } from "./progress";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./select";
import { Separator } from "./separator";
import { Skeleton } from "./skeleton";
import { SlidingTabsList } from "./sliding-tabs";
import { OptimisticSwitch, Switch } from "./switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "./table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./tabs";
import { Textarea } from "./textarea";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./tooltip";
import { RuleCardControls } from "../rules/RuleCardControls";

const css = readFileSync("client/src/index.css", "utf8");

test("Kumo design system imports, tokens and portal isolation are configured", () => {
  const lines = css.split(/\r?\n/).slice(0, 4);
  assert.equal(lines[0], '@import "tailwindcss";');
  assert.equal(lines[1], '@import "@cloudflare/kumo/styles/tailwind";');
  assert.equal(lines[2], '@source "../../node_modules/@cloudflare/kumo/dist/**/*.{js,jsx,ts,tsx}";');
  assert.equal(lines[3], '@custom-variant dark (&:where([data-mode="dark"], [data-mode="dark"] *, .dark, .dark *));');
  assert.match(css, /#root\s*\{[^}]*isolation:\s*isolate;/s);
  assert.match(css, /--pearl-header-height:\s*3\.5rem;/);
  assert.doesNotMatch(css, /pearl\.css|theme-views\.css|tw-animate-css|backdrop-filter:\s*blur/);
  assert.equal(existsSync("client/src/styles/pearl.css"), false);
  assert.equal(existsSync("client/src/styles/theme-views.css"), false);
  assert.equal(existsSync("client/public/pearl-ui-license.txt"), false);
  assert.equal(existsSync("client/src/components/ui/sonner.tsx"), false);
  assert.equal(existsSync("client/src/lib/personalizationTheme.ts"), false);
  assert.equal(existsSync("client/src/lib/themeRuntime.ts"), false);
});

test("all Kumo UI primitives render cleanly via renderToStaticMarkup", () => {
  const html = renderToStaticMarkup(
    <TooltipProvider>
      <ConfirmDialogProvider>
        <Card disableEnterAnimation variant="featured" interactive>
          <CardHeader>
            <CardTitle>Kumo Surface</CardTitle>
            <CardDescription>Flat border-defined card</CardDescription>
          </CardHeader>
          <CardContent>
            <Alert variant="destructive">
              <AlertTitle>Alert Title</AlertTitle>
              <AlertDescription>Alert body copy</AlertDescription>
            </Alert>
            <div className="flex items-center gap-2">
              <Badge>Default</Badge>
              <Badge variant="secondary" title="Status">Secondary</Badge>
              <Badge variant="outline">Outline</Badge>
              <Avatar>
                <AvatarImage src="/avatar.png" alt="Admin" />
                <AvatarFallback>AD</AvatarFallback>
              </Avatar>
            </div>
            <Label htmlFor="host-name">Host name</Label>
            <Input id="host-name" defaultValue="edge-1" />
            <Textarea aria-label="Notes" defaultValue="Kumo textarea" />
            <Checkbox checked aria-label="Accept" />
            <Progress value={42} />
            <Separator />
            <Skeleton className="h-4 w-24" />
            <Switch checked aria-label="Enable" />
            <OptimisticSwitch checked={false} onCheckedChangeAsync={async () => {}} aria-label="Optimistic" />
            <HelpDetails title="Details">More info</HelpDetails>
            <Select value="a" onValueChange={() => {}}>
              <SelectTrigger><SelectValue placeholder="Choose" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="a">Alpha</SelectItem>
                <SelectItem value="b" showIndicator={false}>Beta</SelectItem>
              </SelectContent>
            </Select>
            <Popover>
              <PopoverTrigger asChild><Button variant="outline">Open Popover</Button></PopoverTrigger>
              <PopoverContent>
                <span>Popover Body</span>
                <PopoverClose asChild><Button size="sm">Close</Button></PopoverClose>
              </PopoverContent>
            </Popover>
            <DropdownMenu>
              <DropdownMenuTrigger asChild><Button variant="ghost">Menu</Button></DropdownMenuTrigger>
              <DropdownMenuContent>
                <DropdownMenuLabel>Actions</DropdownMenuLabel>
                <DropdownMenuItem onSelect={() => {}}>Edit</DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onSelect={() => {}}>Delete</DropdownMenuItem>
                <DropdownMenuRadioGroup value="en">
                  <DropdownMenuRadioItem value="en">English</DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
            <Dialog>
              <DialogTrigger asChild><Button>Open Dialog</Button></DialogTrigger>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>Dialog Title</DialogTitle>
                  <DialogDescription>Dialog Description</DialogDescription>
                </DialogHeader>
                <DialogFooter>
                  <Button>Confirm</Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
            <Tooltip>
              <TooltipTrigger asChild><Button variant="secondary">Hover me</Button></TooltipTrigger>
              <TooltipContent>Tooltip text</TooltipContent>
            </Tooltip>
            <Tabs value="t1">
              <TabsList>
                <TabsTrigger value="t1">Tab 1</TabsTrigger>
                <TabsTrigger value="t2">Tab 2</TabsTrigger>
              </TabsList>
              <TabsContent value="t1">Panel 1</TabsContent>
            </Tabs>
          </CardContent>
          <CardFooter>Footer</CardFooter>
        </Card>
      </ConfirmDialogProvider>
    </TooltipProvider>,
  );

  assert.match(html, /Kumo Surface/);
  assert.match(html, /role="alert"/);
  assert.match(html, /title="Status"/);
  assert.match(html, /for="host-name"/);
  assert.match(html, /role="progressbar"/);
  assert.match(html, /aria-valuenow="42"/);
  assert.match(html, /role="switch"[^>]*aria-checked="true"/);
  assert.match(html, /role="combobox"/);
  assert.match(html, /Open Popover/);
  assert.match(html, /Open Dialog/);
  assert.match(html, /Panel 1/);
});

test("UI components use only fine-grained Kumo subpath imports and zero Radix/lucide imports", () => {
  const uiFiles = [
    "button.tsx", "badge.tsx", "alert.tsx", "input.tsx", "textarea.tsx", "label.tsx",
    "card.tsx", "checkbox.tsx", "dialog.tsx", "dropdown-menu.tsx", "popover.tsx", "select.tsx",
    "switch.tsx", "tabs.tsx", "sliding-tabs.tsx", "tooltip.tsx", "avatar.tsx",
    "progress.tsx", "separator.tsx", "skeleton.tsx", "sidebar.tsx",
    "confirm-dialog.tsx", "help-details.tsx",
  ];
  for (const file of uiFiles) {
    const src = readFileSync(`client/src/components/ui/${file}`, "utf8");
    assert.doesNotMatch(src, /from\s+["']@cloudflare\/kumo["']/, `${file} must use fine-grained subpath imports`);
    assert.doesNotMatch(src, /@radix-ui\//, `${file} must not import @radix-ui`);
    assert.doesNotMatch(src, /lucide-react/, `${file} must not import lucide-react`);
    assert.doesNotMatch(src, /class-variance-authority/, `${file} must not import class-variance-authority`);
  }
  const walkSourceFiles = (dir: string, acc: string[] = []): string[] => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) walkSourceFiles(fullPath, acc);
      else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.includes(".test.")) acc.push(fullPath);
    }
    return acc;
  };
  for (const filePath of walkSourceFiles("client/src")) {
    const src = readFileSync(filePath, "utf8");
    assert.doesNotMatch(src, /from\s+["']@cloudflare\/kumo["']/, `${filePath} must not barrel-import @cloudflare/kumo`);
    assert.doesNotMatch(src, /\[&>div\]:/, `${filePath} must not use fragile [&>div]: Progress selector hacks`);
  }
  const appSrc = readFileSync("client/src/App.tsx", "utf8");
  assert.doesNotMatch(appSrc, /from\s+["']@cloudflare\/kumo["']/);
  assert.match(appSrc, /from\s+["']@cloudflare\/kumo\/utils["']/);
  assert.match(appSrc, /from\s+["']@cloudflare\/kumo\/components\/toast["']/);
  assert.match(appSrc, /<KumoLocaleProvider/);
  assert.match(appSrc, /<KumoPortalProvider/);
  assert.match(appSrc, /<Toasty/);
});

test("rule card controls reserve identical space with and without sorting", () => {
  const switchControl = <Switch checked aria-label="Toggle rule" />;
  const handle = <button type="button" className="h-6 w-6" aria-label="Sort rule" />;
  const sortable = renderToStaticMarkup(<RuleCardControls dragHandle={handle}>{switchControl}</RuleCardControls>);
  const filtered = renderToStaticMarkup(<RuleCardControls>{switchControl}</RuleCardControls>);
  for (const html of [sortable, filtered]) {
    assert.match(html, /data-rule-card-controls="" class="flex h-6 shrink-0 items-center gap-1"/);
    assert.match(html, /data-rule-card-drag-slot="" class="flex size-6 shrink-0 items-center justify-center"/);
    assert.match(html, /role="switch"[^>]*aria-checked="true"/);
  }
  assert.equal(sortable.replace(/<button[^>]*aria-label="Sort rule"><\/button>/, ""), filtered);
});

test("host and rule card grids release animation clipping and preserve shadow overflow", () => {
  for (const selector of [".rule-card-grid-static", ".host-card-grid-static", ".host-management-tabs"]) {
    const block = css.slice(css.indexOf(`${selector} {`)).split("}")[0];
    assert.match(block, /contain: layout;/);
    assert.doesNotMatch(block, /contain:[^;]*paint|overflow:\s*(?:hidden|clip)/);
  }
  for (const selector of [".rule-card-grid-static", ".rule-card-grid-static > *", ".host-card-grid-static", ".host-card-grid-static > *", ".host-card-mode-content"]) {
    const block = css.slice(css.indexOf(`${selector} {`)).split("}")[0];
    assert.match(block, /animation:[^;]* backwards;/);
    assert.doesNotMatch(block, /animation:[^;]*\b(?:both|forwards)\b/);
    assert.match(block, /transform: none !important/);
  }
});

test("shared dialogs scroll long forms within short viewports instead of clipping save actions", () => {
  const source = readFileSync("client/src/components/ui/dialog.tsx", "utf8");
  const content = source.match(/"(dialog-panel[^"]+)"/)?.[1];
  assert.ok(content);
  assert.ok(content.split(" ").includes("relative"));
  assert.match(source, /setProperty\("--justforward-dialog-scroll-top", `\$\{event\.currentTarget\.scrollTop\}px`\)/);
  assert.match(source, /top-\[calc\(1rem\+var\(--justforward-dialog-scroll-top,0px\)\)\]/);
  assert.match(content, /overflow-y-auto/);
  assert.match(content, /overflow-x-hidden/);
  assert.doesNotMatch(content, /(?:^|\s)overflow-hidden(?:\s|$)/);
  assert.ok(content.includes("max-h-[min(92svh,calc(100svh-1.5rem))]"));
  assert.ok(content.includes("sm:max-h-[min(92svh,calc(100svh-3rem))]"));
  assert.match(content, /overscroll-contain/);
});

test("overlay scroll locks preserve sticky navigation by locking the document rather than body", () => {
  const rootLock = css.match(/html:has\(> body\[data-scroll-locked\]\),\s*html:has\(> body\[data-dialog-scroll-lock\]\),\s*html:has\(> body\.with-scroll-bars-hidden\)\s*\{([^}]+)\}/)?.[1];
  assert.ok(rootLock);
  assert.match(rootLock, /overflow-y: hidden !important/);
  assert.match(rootLock, /scrollbar-gutter: stable/);
  const bodyLock = css.match(/html body\[data-scroll-locked\],\s*html body\[data-dialog-scroll-lock\],\s*html body\.with-scroll-bars-hidden\s*\{([^}]+)\}/)?.[1];
  assert.ok(bodyLock);
  assert.match(bodyLock, /overflow: visible !important/);
  assert.match(css, /\.pearl-topbar\s*\{[^}]*position:\s*sticky;[^}]*top:\s*0;/s);
  assert.match(css, /--removed-body-scroll-bar-size: 0px !important/);
});

test("selects retain native Base UI focus and open-state behavior", () => {
  for (const props of [{ open: false }, { defaultOpen: false }, { open: true }, { defaultOpen: true }]) {
    const html = renderToStaticMarkup(
      <Select {...props} value="all">
        <SelectTrigger><SelectValue placeholder="All" /></SelectTrigger>
      </Select>,
    );
    assert.match(html, /role="combobox"/);
    assert.match(html, new RegExp(`aria-expanded="${Boolean(props.open ?? props.defaultOpen)}"`));
  }
  const resolvedHtml = renderToStaticMarkup(
    <Select value="gost">
      <SelectTrigger><SelectValue /></SelectTrigger>
      <SelectContent>
        <SelectItem value="gost">GOST</SelectItem>
        <SelectItem value="realm">Realm</SelectItem>
      </SelectContent>
    </Select>,
  );
  assert.match(resolvedHtml, />GOST</);
  assert.doesNotMatch(resolvedHtml, />gost</);

  const textValueHtml = renderToStaticMarkup(
    <Select value="3">
      <SelectTrigger><SelectValue /></SelectTrigger>
      <SelectContent>
        <SelectItem value="3" textValue="HK Tunnel"><span>HK Tunnel</span><span>TLS</span></SelectItem>
      </SelectContent>
    </Select>,
  );
  assert.match(textValueHtml, />HK Tunnel</);
  assert.doesNotMatch(textValueHtml, />3</);

  const source = readFileSync("client/src/components/ui/select.tsx", "utf8");
  assert.match(source, /SelectPrimitive\.Root/);
  assert.match(source, /alignItemWithTrigger=\{false\}/);
  assert.match(source, /<SelectPortal>/);
});

test("Kumo buttons preserve asChild composition, form semantics, icon labels, and caller overrides", () => {
  const html = renderToStaticMarkup(<>
    <Button asChild variant="outline"><a href="/rules" aria-label="Forwarding rules">Open rules</a></Button>
    <Button type="submit" disabled className="h-12 bg-destructive">Save Notification Settings</Button>
    <Button size="icon" title="Check latency"><HardDrivesIcon className="h-4 w-4" /></Button>
    <Button size="icon" title="Tooltip text" aria-label="Custom icon label"><HardDrivesIcon className="h-4 w-4" /></Button>
  </>);
  assert.match(html, /<a[^>]*href="\/rules"/);
  assert.match(html, /aria-label="Forwarding rules"/);
  assert.equal((html.match(/<button/g) || []).length, 3);
  assert.match(html, /type="submit"/);
  assert.match(html, /disabled=""/);
  assert.match(html, /h-12 bg-destructive/);
  assert.match(html, /pearl-button/);
  assert.match(html, /aria-label="Check latency"/);
  assert.match(html, /aria-label="Custom icon label"/);
});

test("Kumo fields retain validation, autocomplete, read-only and disabled contracts", () => {
  const html = renderToStaticMarkup(<>
    <Input id="email" name="email" type="email" autoComplete="email" required aria-invalid="true" />
    <Input name="quota" type="number" min={0} max={100} readOnly defaultValue={5} />
    <Textarea aria-label="Description" disabled defaultValue="Long English description" />
  </>);
  assert.match(html, /type="email"/);
  assert.match(html, /autoComplete="email"/);
  assert.match(html, /required=""/);
  assert.match(html, /aria-invalid="true"/);
  assert.match(html, /min="0" max="100"/);
  assert.match(html, /readOnly=""/);
  assert.match(html, /disabled=""/);
  assert.match(html, /pearl-field/);
});

test("Cards can opt out of entrances and dense tables retain cell-level overrides", () => {
  const html = renderToStaticMarkup(
    <Card disableEnterAnimation className="border-destructive">
      <Table>
        <TableHeader><TableRow><TableHead>Traffic / Expiration</TableHead></TableRow></TableHeader>
        <TableBody><TableRow data-state="selected"><TableCell className="sticky left-0 bg-card">1.25 GB</TableCell></TableRow></TableBody>
      </Table>
    </Card>,
  );
  assert.doesNotMatch(html, /stagger-card/);
  assert.match(html, /border-destructive/);
  assert.match(html, /overflow-auto/);
  assert.match(html, /sticky left-0 bg-card/);
  assert.match(html, /data-state="selected"/);
});

test("Progress uses Kumo white-track + blue-fill with GPU transform, Label preserves space-y spacing, and HostStatusDot avoids clip overflow", () => {
  const html = renderToStaticMarkup(<>
    <Label htmlFor="pwd">Current password</Label>
    <Progress value={35} />
    <Switch checked disabled aria-label="Enable forwarding" instant />
    <HostStatusDot host={{ isOnline: true }} />
  </>);
  const labelClass = html.match(/<label[^>]*class="([^"]+)"/)?.[1] || "";
  assert.doesNotMatch(labelClass, /(?:^|\s)m-0(?:\s|$)/, "Label must not emit m-0 which overrides Tailwind v4 space-y-* margin-block-end");
  assert.match(html, /role="progressbar"/);
  assert.match(html, /aria-valuenow="35"/);
  assert.match(html, /bg-kumo-control/);
  assert.match(html, /ring-kumo-line/);
  assert.match(html, /bg-kumo-brand/);
  assert.match(html, /width:100%;transform:translateX\(-65%\)/);
  assert.doesNotMatch(html, /transition-\[width\]/);
  assert.match(html, /<button[^>]*role="switch"/);
  assert.match(html, /aria-checked="true"/);
  assert.match(html, /disabled=""/);
  assert.match(html, /relative inline-flex size-4 shrink-0 items-center justify-center/);
});

test("Sliding tabs retain intrinsic long-label widths and aria-selected semantics", () => {
  const html = renderToStaticMarkup(
    <Tabs value="notifications">
      <SlidingTabsList
        activeValue="notifications"
        onValueChange={() => {}}
        items={[
          { value: "system", label: "System Configuration" },
          { value: "notifications", label: "Notification Channels", icon: HardDrivesIcon, badge: 120 },
        ]}
      />
    </Tabs>,
  );
  assert.match(html, /pearl-tab-indicator/);
  assert.match(html, /minmax\(max-content, auto\)/);
  assert.match(html, /aria-selected="true"/);
});

test("Theme primary and destructive controls meet WCAG AA contrast (>= 4.5:1) in light and dark palettes", () => {
  const lightStart = css.indexOf("\n:root {");
  const darkStart = css.indexOf('\n[data-mode="dark"],');
  const layerBaseStart = css.indexOf("\n@layer base {");
  const light = css.slice(lightStart, darkStart);
  const dark = css.slice(darkStart, layerBaseStart);
  const luminance = (hex: string) => {
    const rgb = hex.slice(1).match(/../g)!.map(pair => {
      const c = parseInt(pair, 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
  };
  for (const theme of [light, dark]) {
    const value = (key: string) => theme.match(new RegExp(`--${key}:\\s*(#[0-9a-fA-F]{6});`))![1];
    for (const [text, background] of [
      ["primary-foreground", "primary"],
      ["destructive-foreground", "destructive"],
    ]) {
      const a = luminance(value(text));
      const b = luminance(value(background));
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      assert.ok(ratio >= 4.5, `${text}/${background}: ${ratio.toFixed(2)}`);
    }
  }
  const darkDestructive = dark.match(/--destructive:\s*(#[0-9a-fA-F]{6});/)![1];
  for (const surface of ["#171717", "#262626"]) {
    const a = luminance(darkDestructive);
    const b = luminance(surface);
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    assert.ok(ratio >= 4.5, `dark text-destructive (${darkDestructive}) on ${surface}: ${ratio.toFixed(2)}`);
  }
});

test("Mobile sidebar reserves native safe areas on the drawer, not its utility-padded children", () => {
  assert.match(css, /--justforward-safe-area-top: var\(--safe-area-inset-top, env\(safe-area-inset-top, 0px\)\)/);
  assert.match(css, /--justforward-safe-area-bottom: var\(--safe-area-inset-bottom, env\(safe-area-inset-bottom, 0px\)\)/);
  const unlayered = css.slice(css.indexOf("/* The fixed drawer"), css.indexOf("/* Unified scrollbar"));
  assert.match(unlayered, /\[data-mobile-sidebar="true"\] \{/);
  assert.match(unlayered, /box-sizing: border-box/);
  assert.match(unlayered, /padding-top: var\(--justforward-safe-area-top\)/);
  assert.match(unlayered, /padding-bottom: var\(--justforward-safe-area-bottom\)/);
  assert.doesNotMatch(unlayered, /@layer/);
});

test("Content switches render real content immediately without initial fade or layout scaling", () => {
  const html = renderToStaticMarkup(
    <ContentTransition transitionKey="rules" className="test-content">
      <button type="button">Existing action</button>
    </ContentTransition>,
  );
  assert.match(html, /class="test-content"/);
  assert.match(html, /Existing action/);
  assert.doesNotMatch(html, /inert=""|aria-hidden="true"|opacity:0|scale\(/);
});

test("Featured, interactive and hoverable cards preserve nested controls and caller attributes", () => {
  const html = renderToStaticMarkup(
    <Card
      variant="featured"
      interactive
      disableEnterAnimation
      id="rule-42"
      data-state="selected"
      className="bg-destructive rounded-none"
      style={{ opacity: 0.7 }}
    >
      <Button type="button" disabled>Copy</Button>
    </Card>,
  );
  assert.match(html, /pearl-card-featured pearl-card-interactive/);
  assert.match(html, /bg-destructive rounded-none/);
  assert.match(html, /id="rule-42" data-state="selected"/);
  assert.match(html, /style="opacity:0.7"/);
  assert.doesNotMatch(html, /variant=|interactive=|stagger-card|role="button"/);
  assert.match(html, /<button[^>]*type="button"/);
  assert.match(html, /<button[^>]*disabled=""/);

  const hoverHtml = renderToStaticMarkup(<Card hoverable disableEnterAnimation><span>Statistics</span></Card>);
  assert.match(hoverHtml, /pearl-hover-card/);
  assert.doesNotMatch(hoverHtml, /hoverable=|role="button"|stagger-card/);
});

test("Reduced-motion and motion-paused rules cover all Kumo layout and transition primitives", () => {
  assert.doesNotMatch(css, /data-justforward-motion-disabled/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(css, /html\[data-justforward-motion-paused\] \.tab-content-enter/);
  assert.match(css, /@supports \(interpolate-size: allow-keywords\)/);
  assert.match(css, /pearl-disclosure::details-content/);
});

test("Settings deep links use URL search tab state and initial password change replaces legacy Setup wizard", () => {
  const settingsSrc = readFileSync("client/src/pages/Settings.tsx", "utf8");
  assert.match(settingsSrc, /useUrlTab<SettingsTab>/);
  assert.doesNotMatch(settingsSrc, /location\.split\("\?"\)/);
  assert.match(settingsSrc, /translateErrorNotificationText\(updateInfo\.error\)/);

  assert.equal(existsSync("client/src/pages/Setup.tsx"), false);
  const forcePwdSrc = readFileSync("client/src/components/ForcePasswordChange.tsx", "utf8");
  assert.match(forcePwdSrc, /auth\.completeInitialPassword/);
  assert.match(forcePwdSrc, /修改初始默认密码/);
});

test("Round 2 WCAG AA accessibility: viewport zoom, Home contrast, Select/Switch/Progress names, and UserSelect aria-controls", () => {
  const indexHtml = readFileSync("index.html", "utf8");
  assert.doesNotMatch(indexHtml, /maximum-scale\s*=\s*1\b/, "index.html viewport meta must allow pinch-to-zoom");

  const homeSrc = readFileSync("client/src/pages/Home.tsx", "utf8");
  assert.doesNotMatch(homeSrc, /text-muted-foreground\/70/, "Home.tsx must not render low-contrast /70 muted pills");

  const lgSrc = readFileSync("client/src/pages/LookingGlass.tsx", "utf8");
  assert.match(lgSrc, /<Label htmlFor="looking-glass-host">\{translateText\("测试主机"\)\}<\/Label>[\s\S]*?<SelectTrigger id="looking-glass-host">/);
  assert.match(lgSrc, /<Label htmlFor="looking-glass-method">\{translateText\("测试类型"\)\}<\/Label>[\s\S]*?<SelectTrigger id="looking-glass-method">/);

  const hostsSrc = readFileSync("client/src/pages/Hosts.tsx", "utf8");
  assert.match(hostsSrc, /<SelectTrigger[^>]*aria-label=\{translateText\("每页数量"\)\}/);
  const resourceRow = hostsSrc.slice(hostsSrc.indexOf("function HostListResourceRow"), hostsSrc.indexOf("export function HostListFlowPair"));
  assert.match(resourceRow, /<Progress[^>]*aria-label=\{label\}/);
  assert.match(hostsSrc, /case "memory":[\s\S]*label=\{translateText\("内存"\)\}/);

  const rulesSrc = readFileSync("client/src/pages/Rules.tsx", "utf8");
  assert.match(rulesSrc, /<SelectTrigger[^>]*aria-label=\{translateText\("每页数量"\)\}/);

  const usersSrc = readFileSync("client/src/pages/Users.tsx", "utf8");
  const forwardSwitches = [...usersSrc.matchAll(/<OptimisticSwitch[^\n]*updateForwardAccessMutation[^\n]*/g)];
  assert.equal(forwardSwitches.length, 2, "both mobile and desktop forward switches exist");
  for (const match of forwardSwitches) {
    assert.match(match[0], /aria-label=\{translateText\("转发总开关"\)\}/);
  }
  const userProgressBars = [...usersSrc.matchAll(/<Progress[^\n]*value=\{pct\}[^\n]*/g)];
  assert.equal(userProgressBars.length, 2);
  for (const match of userProgressBars) {
    assert.match(match[0], /aria-label=/);
  }

  const userSelectSrc = readFileSync("client/src/components/UserSelect.tsx", "utf8");
  assert.match(userSelectSrc, /aria-controls=\{open \? listId : undefined\}/);
});

test("Round 2 dialog focus retention: disabling or unmounting a focused button inside Dialog keeps focus trapped and batch status ops release close lock", async () => {
  const rulesSrc = readFileSync("client/src/pages/Rules.tsx", "utf8");
  const statusOp = rulesSrc.slice(rulesSrc.indexOf("const runBatchStatusOp ="), rulesSrc.indexOf("const runBatchDeleteOp ="));
  assert.doesNotMatch(statusOp, /await\s+invalidateRuleQueries/, "runBatchStatusOp must not hold modal close lock across background query invalidation");

  const dialogSrc = readFileSync("client/src/components/ui/dialog.tsx", "utf8");
  assert.match(dialogSrc, /bindDialogFocusRetention\(panelRef\.current\)/);

  const win = new Window({ url: "http://localhost" });
  const globals: Record<string, unknown> = {
    window: win,
    document: win.document,
    Node: win.Node,
    MutationObserver: win.MutationObserver,
  };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value });

  const outsideTrigger = document.createElement("button");
  outsideTrigger.textContent = "批量管理";
  const panel = document.createElement("div");
  panel.tabIndex = -1;
  const pauseBtn = document.createElement("button");
  pauseBtn.textContent = "暂停";
  const removeBtn = document.createElement("button");
  removeBtn.textContent = "后台执行";
  panel.append(pauseBtn, removeBtn);
  document.body.append(outsideTrigger, panel);

  const dispatchFocus = (target: Element, type: "focusin" | "focusout", relatedTarget?: Element) => {
    target.dispatchEvent(new win.FocusEvent(type, { bubbles: true, relatedTarget: relatedTarget as any }) as unknown as Event);
  };

  const cleanup = bindDialogFocusRetention(panel);
  try {
    // 1. Disabling a focused button inside DialogPanel restores focus to the panel instead of dropping to body.
    pauseBtn.focus();
    dispatchFocus(pauseBtn, "focusin");
    pauseBtn.blur();
    pauseBtn.disabled = true;
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(document.activeElement === panel, true, `focus must return to dialog panel when focused child disables (got ${document.activeElement?.tagName})`);

    // 2. Unmounting a focused button inside DialogPanel also restores focus to the panel.
    removeBtn.focus();
    dispatchFocus(removeBtn, "focusin");
    removeBtn.remove();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(document.activeElement === panel, true, `focus must return to dialog panel when focused child unmounts (got ${document.activeElement?.tagName})`);

    // 3. Moving focus intentionally to an external popup/element does not get hijacked back.
    const nestedPopupBtn = document.createElement("button");
    document.body.append(nestedPopupBtn);
    dispatchFocus(panel, "focusout", nestedPopupBtn);
    nestedPopupBtn.focus();
    const extra = document.createElement("span");
    panel.append(extra);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(document.activeElement === nestedPopupBtn, true, "focus moved outside to nested overlay must not be stolen");

    // 4. While panel is closing (data-ending-style), focus restoration must not pull focus back from trigger.
    panel.focus();
    dispatchFocus(panel, "focusin");
    panel.setAttribute("data-ending-style", "");
    outsideTrigger.focus();
    extra.remove();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(document.activeElement === outsideTrigger, true, "closing dialog must not steal return focus");
  } finally {
    cleanup();
    await win.happyDOM.close();
    for (const [key, desc] of previous) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
