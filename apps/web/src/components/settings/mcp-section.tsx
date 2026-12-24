"use client";

import { useActionState, useEffect, useState, useTransition } from "react";
import { Bot, Check, Copy, KeyRound, Plus, ShieldAlert, Terminal } from "lucide-react";
import type { McpSettingsValues, McpTokenScope } from "@magnemite/db";
import {
  type CreateMcpTokenState,
  createMcpToken,
  revokeMcpToken,
  updateMcpSettings,
} from "@/actions/mcp";
import type { ActionState } from "@/actions/rollouts";
import { RelativeTime } from "@/components/relative-time";
import { Outcome } from "@/components/settings/setting-fields";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SaveButton } from "@/components/ui/save-button";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { cn } from "@/lib/utils";

export type McpTokenRow = {
  id: string;
  label: string;
  prefix: string;
  scope: McpTokenScope;
  revoked: boolean;
  useCount: number;
  lastUsedAt: string | null;
  createdAt: string;
};

function CopyButton({ value, label = "Copy" }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);

  const onCopy = () => {
    void navigator.clipboard.writeText(value).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    });
  };

  return (
    <Button type="button" variant="outline" size="sm" onClick={onCopy}>
      {copied ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />}
      {copied ? "Copied" : label}
    </Button>
  );
}

/**
 * Settings -> MCP: master switch, operational guardrails, bearer tokens, and
 * ready-to-paste client snippets for Streamable HTTP MCP clients.
 */
export function McpSection({
  settings,
  tokens,
  endpointUrl,
  disabled,
}: {
  settings: McpSettingsValues;
  tokens: McpTokenRow[];
  endpointUrl: string;
  disabled: boolean;
}) {
  // Lifted so the "Connect a client" card can interpolate a freshly minted
  // token right into the JSON and CLI snippets before the operator navigates away.
  const [tokenState, tokenAction] = useActionState<CreateMcpTokenState, FormData>(
    createMcpToken,
    {},
  );

  return (
    <>
      <McpPolicyCard settings={settings} disabled={disabled} />
      <McpTokensCard
        tokens={tokens}
        tokenState={tokenState}
        tokenAction={tokenAction}
        disabled={disabled}
      />
      <McpConnectCard
        endpointUrl={endpointUrl}
        mintedToken={tokenState.token ?? null}
        enabled={settings.enabled}
      />
    </>
  );
}

function GuardrailRow({
  id,
  name,
  label,
  hint,
  checked,
  onCheckedChange,
  disabled,
  warning,
}: {
  id: string;
  name: string;
  label: string;
  hint: string;
  checked: boolean;
  onCheckedChange: (next: boolean) => void;
  disabled: boolean;
  warning?: boolean;
}) {
  return (
    <div className="flex items-start justify-between gap-4 rounded-lg border border-border bg-subtle/40 p-3">
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <Label htmlFor={id}>{label}</Label>
          {warning ? (
            <Badge variant="warning" className="text-[11px]">
              High risk
            </Badge>
          ) : null}
        </div>
        <p className="mt-1 text-xs text-muted-foreground">{hint}</p>
      </div>
      <Switch id={id} checked={checked} onCheckedChange={onCheckedChange} disabled={disabled} />
      {/* Explicit hidden input so form submission always reflects the switch
          state cleanly, even when unchecked. */}
      <input type="hidden" name={name} value={checked ? "on" : "off"} />
    </div>
  );
}

function McpPolicyCard({ settings, disabled }: { settings: McpSettingsValues; disabled: boolean }) {
  const [state, formAction] = useActionState<ActionState, FormData>(updateMcpSettings, {});

  const [enabled, setEnabled] = useState(settings.enabled);
  const [allowShellExec, setAllowShellExec] = useState(settings.allowShellExec);
  const [allowReboot, setAllowReboot] = useState(settings.allowReboot);
  const [allowRollouts, setAllowRollouts] = useState(settings.allowRollouts);
  const [allowHostScaling, setAllowHostScaling] = useState(settings.allowHostScaling);

  // React resets form inputs after a server action completes; sync controlled
  // switches back to the latest persisted props so they never snap back.
  useEffect(() => {
    setEnabled(settings.enabled);
    setAllowShellExec(settings.allowShellExec);
    setAllowReboot(settings.allowReboot);
    setAllowRollouts(settings.allowRollouts);
    setAllowHostScaling(settings.allowHostScaling);
  }, [
    state,
    settings.enabled,
    settings.allowShellExec,
    settings.allowReboot,
    settings.allowRollouts,
    settings.allowHostScaling,
  ]);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Bot className="h-4 w-4 text-muted-foreground" />
          MCP server
          {settings.enabled ? (
            <Badge variant="success">Enabled</Badge>
          ) : (
            <Badge variant="outline">Off</Badge>
          )}
        </CardTitle>
        <CardDescription>
          Expose a Streamable HTTP Model Context Protocol server so AI assistants (Claude Code,
          Cursor, Antigravity) can inspect and control your fleet. Off by default.
        </CardDescription>
      </CardHeader>

      <CardContent>
        <form action={formAction} className="flex flex-col gap-5">
          <div className="flex items-start justify-between gap-4 rounded-lg border border-border p-3.5">
            <div>
              <Label htmlFor="mcp-enabled">Enable MCP server</Label>
              <p className="mt-1 text-xs text-muted-foreground">
                Turning this off immediately rejects every MCP request, leaving existing tokens
                intact for when you turn it back on.
              </p>
            </div>
            <Switch
              id="mcp-enabled"
              checked={enabled}
              onCheckedChange={setEnabled}
              disabled={disabled}
            />
            <input type="hidden" name="enabled" value={enabled ? "on" : "off"} />
          </div>

          <div className={cn("flex flex-col gap-3 transition-opacity", !enabled && "opacity-55")}>
            <div>
              <h4 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                <ShieldAlert className="h-3.5 w-3.5" />
                Operator guardrails
              </h4>
              <p className="mt-1 text-xs text-muted-foreground">
                Applies to <strong>Operator</strong> tokens only — <strong>Read-only</strong> tokens
                can never run control tools regardless of these switches. Disabled tools are hidden
                from <code className="font-mono">tools/list</code> and refused on call. Every
                operator call is recorded in the audit log.
              </p>
            </div>

            <div className="flex flex-col gap-2.5">
              <GuardrailRow
                id="mcp-allow-shell"
                name="allowShellExec"
                label="Allow shell commands"
                hint="Lets Operator tokens run arbitrary root shell commands on boxes and hosts via exec_device. Off by default."
                checked={allowShellExec}
                onCheckedChange={setAllowShellExec}
                disabled={disabled}
                warning
              />
              <GuardrailRow
                id="mcp-allow-reboot"
                name="allowReboot"
                label="Allow box reboots"
                hint="Lets Operator tokens reboot boxes via agent (reboot_device) or Rotom. Linux hosts are always refused."
                checked={allowReboot}
                onCheckedChange={setAllowReboot}
                disabled={disabled}
              />
              <GuardrailRow
                id="mcp-allow-rollouts"
                name="allowRollouts"
                label="Allow rollouts, builds & config pushes"
                hint="Lets Operator tokens start, resume, retry or cancel rollouts, cache/approve/prune versions, and push MITM configs."
                checked={allowRollouts}
                onCheckedChange={setAllowRollouts}
                disabled={disabled}
              />
              <GuardrailRow
                id="mcp-allow-host-scale"
                name="allowHostScaling"
                label="Allow host scaling & converge"
                hint="Lets Operator tokens scale Redroid containers, change worker/memory overrides, adopt hosts, and trigger compose converges."
                checked={allowHostScaling}
                onCheckedChange={setAllowHostScaling}
                disabled={disabled}
              />
            </div>
          </div>

          <Outcome state={state} />

          {!disabled ? (
            <div className="flex justify-end">
              <SaveButton state={state} />
            </div>
          ) : null}
        </form>
      </CardContent>
    </Card>
  );
}

function McpTokensCard({
  tokens,
  tokenState,
  tokenAction,
  disabled,
}: {
  tokens: McpTokenRow[];
  tokenState: CreateMcpTokenState;
  tokenAction: (formData: FormData) => void;
  disabled: boolean;
}) {
  const [pending, startTransition] = useTransition();
  const [scope, setScope] = useState<string>("READ_ONLY");

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <KeyRound className="h-4 w-4 text-muted-foreground" />
          Access tokens
        </CardTitle>
        <CardDescription>
          Mint one token per client or person so you can revoke one without rotating the rest. Only
          the sha256 hash is stored, so a token is shown once.
        </CardDescription>
      </CardHeader>

      <CardContent className="flex flex-col gap-5">
        {tokenState.token ? (
          <div className="flex flex-col gap-2 rounded-md border border-success/40 bg-success/10 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-medium">
                <KeyRound className="h-4 w-4" />
                Copy this now (it is not shown again)
              </div>
              <CopyButton value={tokenState.token} label="Copy token" />
            </div>
            <code className="block break-all rounded bg-background p-2 font-mono text-xs">
              {tokenState.token}
            </code>
          </div>
        ) : null}

        {tokens.length > 0 ? (
          <Table containerClassName="lg:max-h-[24rem]">
            <TableHeader>
              <TableRow>
                <TableHead>Label</TableHead>
                <TableHead>Scope</TableHead>
                <TableHead>Prefix</TableHead>
                <TableHead>Calls</TableHead>
                <TableHead>Last used</TableHead>
                <TableHead>Created</TableHead>
                <TableHead className="w-24" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {tokens.map((token) => (
                <TableRow key={token.id}>
                  <TableCell>
                    <span className={token.revoked ? "text-muted-foreground line-through" : ""}>
                      {token.label}
                    </span>
                  </TableCell>
                  <TableCell>
                    {token.scope === "OPERATOR" ? (
                      <Badge variant="warning">Operator</Badge>
                    ) : (
                      <Badge variant="info">Read-only</Badge>
                    )}
                  </TableCell>
                  <TableCell className="font-mono text-xs">{token.prefix}…</TableCell>
                  <TableCell className="font-mono text-xs tabular-nums">{token.useCount}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {token.lastUsedAt ? <RelativeTime value={token.lastUsedAt} /> : "Never"}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    <RelativeTime value={token.createdAt} />
                  </TableCell>
                  <TableCell className="text-right">
                    {!token.revoked && !disabled ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={pending}
                        onClick={() => startTransition(() => void revokeMcpToken(token.id))}
                      >
                        Revoke
                      </Button>
                    ) : token.revoked ? (
                      <Badge variant="secondary">revoked</Badge>
                    ) : null}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : (
          <p className="text-sm text-muted-foreground">
            No MCP tokens yet. Mint a Read-only token to start exploring safely, or an Operator
            token to control the fleet.
          </p>
        )}

        {!disabled ? (
          <form action={tokenAction} className="flex flex-wrap items-end gap-3">
            <div className="flex flex-col gap-2">
              <Label htmlFor="mcp-token-label">Label</Label>
              <Input
                id="mcp-token-label"
                name="label"
                placeholder="claude-code"
                required
                className="w-52"
              />
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="mcp-token-scope">Scope</Label>
              <Select
                id="mcp-token-scope"
                name="scope"
                value={scope}
                onValueChange={setScope}
                className="w-44"
                options={[
                  { value: "READ_ONLY", label: "Read-only" },
                  { value: "OPERATOR", label: "Operator" },
                ]}
              />
            </div>
            <Button type="submit" variant="outline">
              <Plus />
              New token
            </Button>
            {tokenState.error ? (
              <p className="w-full text-sm text-destructive">{tokenState.error}</p>
            ) : null}
          </form>
        ) : null}
      </CardContent>
    </Card>
  );
}

function McpConnectCard({
  endpointUrl,
  mintedToken,
  enabled,
}: {
  endpointUrl: string;
  mintedToken: string | null;
  enabled: boolean;
}) {
  const token = mintedToken ?? "<mcp-token>";

  const jsonConfig = JSON.stringify(
    {
      mcpServers: {
        magnemite: {
          url: endpointUrl,
          headers: {
            Authorization: `Bearer ${token}`,
          },
        },
      },
    },
    null,
    2,
  );

  const claudeCli = `claude mcp add --transport http magnemite ${endpointUrl} \\\n  --header "Authorization: Bearer ${token}"`;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Terminal className="h-4 w-4 text-muted-foreground" />
          Connect a client
        </CardTitle>
        <CardDescription>
          Point any Streamable HTTP MCP client at this endpoint with a bearer token from above.
        </CardDescription>
      </CardHeader>

      <CardContent className="flex flex-col gap-5">
        {!enabled ? (
          <p className="rounded-lg border border-border bg-muted/40 p-3 text-xs text-muted-foreground">
            The MCP server is currently turned off. Flip <strong>Enable MCP server</strong> above
            and save before connecting a client.
          </p>
        ) : null}

        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <Label>Endpoint (Streamable HTTP)</Label>
            <CopyButton value={endpointUrl} label="Copy URL" />
          </div>
          <code className="block overflow-x-auto rounded-lg border border-border bg-subtle px-3 py-2 font-mono text-xs">
            {endpointUrl}
          </code>
        </div>

        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <Label>Cursor, Antigravity &amp; generic MCP config (mcp.json)</Label>
            <CopyButton value={jsonConfig} label="Copy JSON" />
          </div>
          <pre className="overflow-x-auto rounded-lg border border-border bg-subtle p-3 font-mono text-xs">
            {jsonConfig}
          </pre>
        </div>

        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <Label>Claude Code CLI</Label>
            <CopyButton value={claudeCli} label="Copy command" />
          </div>
          <pre className="overflow-x-auto rounded-lg border border-border bg-subtle p-3 font-mono text-xs">
            {claudeCli}
          </pre>
        </div>

        <div className="grid grid-cols-1 gap-3 rounded-lg border border-border bg-subtle/40 p-3.5 text-xs sm:grid-cols-2">
          <div>
            <p className="font-medium text-foreground">Read-only tools</p>
            <p className="mt-1 text-muted-foreground">
              Fleet summary, integration health, list/inspect devices &amp; hosts, metric history,
              groups (without secrets), rollouts, versions, monitoring rules &amp; events, and audit
              logs.
            </p>
          </div>
          <div>
            <p className="font-medium text-foreground">Operator tools</p>
            <p className="mt-1 text-muted-foreground">
              Maintenance mode, approvals, device rename/group/notes, live screenshots &amp; logs,
              Rotom actions &amp; sync, source polls, monitoring rules, config preview — plus
              guardrailed reboots, rollouts, config pushes, host scaling, and shell exec.
            </p>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
