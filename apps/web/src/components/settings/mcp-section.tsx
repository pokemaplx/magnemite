"use client";

import { useActionState, useEffect, useState, useTransition } from "react";
import {
  Bot,
  Check,
  Copy,
  KeyRound,
  Plus,
  ShieldAlert,
  SlidersHorizontal,
  Terminal,
} from "lucide-react";
import type { McpSettingsValues, McpTokenScope } from "@magnemite/db";
import {
  ALL_MCP_PERMISSIONS,
  type McpPermissionId,
  READ_ONLY_MCP_PERMISSIONS,
  describeTokenPermissionPreset,
} from "@magnemite/db/mcp-permissions";
import {
  type CreateMcpTokenState,
  createMcpToken,
  revokeMcpToken,
  updateMcpSettings,
  updateMcpTokenPermissions,
} from "@/actions/mcp";
import type { ActionState } from "@/actions/rollouts";
import { RelativeTime } from "@/components/relative-time";
import { McpPermissionTree } from "@/components/settings/mcp-permission-tree";
import { Outcome } from "@/components/settings/setting-fields";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SaveButton } from "@/components/ui/save-button";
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
  permissions: McpPermissionId[];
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
 * Settings -> MCP: master switch, granular global permission checkboxes,
 * per-token permissions, and ready-to-paste client snippets.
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
  const [tokenState, tokenAction] = useActionState<CreateMcpTokenState, FormData>(
    createMcpToken,
    {},
  );

  return (
    <>
      <McpPolicyCard settings={settings} disabled={disabled} />
      <McpTokensCard
        tokens={tokens}
        globalPermissions={settings.permissions}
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

function McpPolicyCard({ settings, disabled }: { settings: McpSettingsValues; disabled: boolean }) {
  const [state, formAction] = useActionState<ActionState, FormData>(updateMcpSettings, {});
  const [enabled, setEnabled] = useState(settings.enabled);
  const [permissions, setPermissions] = useState<McpPermissionId[]>(settings.permissions);

  useEffect(() => {
    setEnabled(settings.enabled);
    setPermissions(settings.permissions);
  }, [state, settings.enabled, settings.permissions]);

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
                Allowed permissions (global ceiling)
              </h4>
              <p className="mt-1 text-xs text-muted-foreground">
                Choose exactly which permissions and sub-permissions are allowed across MCP. A token
                can only exercise permissions enabled both <strong>here</strong> and on the token
                itself. Unchecked tools are hidden from{" "}
                <code className="font-mono">tools/list</code> and refused on call. Every write or
                credential read is written to the audit log.
              </p>
            </div>

            <McpPermissionTree
              selected={permissions}
              onChange={setPermissions}
              inputName="permissions"
              disabled={disabled}
            />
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

function TokenPermissionBadge({ permissions }: { permissions: readonly McpPermissionId[] }) {
  const preset = describeTokenPermissionPreset(permissions);
  if (preset === "read-only") return <Badge variant="info">Read-only</Badge>;
  if (preset === "operator")
    return <Badge variant="warning">All ({ALL_MCP_PERMISSIONS.length})</Badge>;
  return (
    <Badge variant="outline" className="font-mono">
      Custom ({permissions.length}/{ALL_MCP_PERMISSIONS.length})
    </Badge>
  );
}

function McpTokensCard({
  tokens,
  globalPermissions,
  tokenState,
  tokenAction,
  disabled,
}: {
  tokens: McpTokenRow[];
  globalPermissions: McpPermissionId[];
  tokenState: CreateMcpTokenState;
  tokenAction: (formData: FormData) => void;
  disabled: boolean;
}) {
  const [pending, startTransition] = useTransition();
  const [newPermissions, setNewPermissions] = useState<McpPermissionId[]>([
    ...READ_ONLY_MCP_PERMISSIONS,
  ]);
  const [editingToken, setEditingToken] = useState<McpTokenRow | null>(null);
  const [editPerms, setEditPerms] = useState<McpPermissionId[]>([]);
  const [editError, setEditError] = useState<string | null>(null);

  const openEdit = (row: McpTokenRow) => {
    setEditingToken(row);
    setEditPerms(row.permissions);
    setEditError(null);
  };

  const saveEdit = () => {
    if (!editingToken) return;
    setEditError(null);
    startTransition(async () => {
      const res = await updateMcpTokenPermissions(editingToken.id, editPerms);
      if (res.error) {
        setEditError(res.error);
        return;
      }
      setEditingToken(null);
    });
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <KeyRound className="h-4 w-4 text-muted-foreground" />
          Access tokens
        </CardTitle>
        <CardDescription>
          Mint one token per client or person with its own permission checkboxes. Only the sha256
          hash is stored, so a token is shown once.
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
                <TableHead>Permissions</TableHead>
                <TableHead>Prefix</TableHead>
                <TableHead>Calls</TableHead>
                <TableHead>Last used</TableHead>
                <TableHead>Created</TableHead>
                <TableHead className="w-36" />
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
                    <TokenPermissionBadge permissions={token.permissions} />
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
                      <div className="flex items-center justify-end gap-1">
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={pending}
                          onClick={() => openEdit(token)}
                        >
                          <SlidersHorizontal className="h-3.5 w-3.5" />
                          Edit
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={pending}
                          onClick={() => startTransition(() => void revokeMcpToken(token.id))}
                        >
                          Revoke
                        </Button>
                      </div>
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
            No MCP tokens yet. Pick the exact permissions below and mint one.
          </p>
        )}

        {!disabled ? (
          <form
            action={tokenAction}
            className="flex flex-col gap-4 rounded-lg border border-border bg-subtle/20 p-4"
          >
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="mcp-token-label">New token label</Label>
                <Input
                  id="mcp-token-label"
                  name="label"
                  placeholder="claude-code"
                  required
                  className="w-60"
                />
              </div>
              <Button type="submit" variant="outline" disabled={newPermissions.length === 0}>
                <Plus />
                New token
              </Button>
            </div>

            <div className="flex flex-col gap-2">
              <Label className="text-xs text-muted-foreground">
                Token permissions (tick groups or individual sub-permissions)
              </Label>
              <McpPermissionTree
                selected={newPermissions}
                onChange={setNewPermissions}
                inputName="permissions"
                globalCeiling={globalPermissions}
                compact
              />
            </div>

            {tokenState.error ? (
              <p className="text-sm text-destructive">{tokenState.error}</p>
            ) : null}
          </form>
        ) : null}

        <Dialog
          open={Boolean(editingToken)}
          onOpenChange={(open) => {
            if (!open) setEditingToken(null);
          }}
        >
          <DialogContent
            overlayClassName="dialog-overlay-motion"
            className="dialog-content-motion max-w-2xl overflow-hidden p-0"
          >
            <div className="flex max-h-[calc(85dvh-2px)] flex-col">
              <DialogHeader className="mb-0 shrink-0 border-b border-border px-6 py-4 pr-12">
                <DialogTitle>Edit permissions — {editingToken?.label}</DialogTitle>
                <DialogDescription>
                  Changes take effect on the next MCP request without rotating the token.
                </DialogDescription>
              </DialogHeader>

              <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain px-6 py-4">
                <McpPermissionTree
                  selected={editPerms}
                  onChange={setEditPerms}
                  globalCeiling={globalPermissions}
                  compact
                />
              </div>

              <DialogFooter className="mt-0 shrink-0 flex-col gap-2 border-t border-border bg-card px-6 py-3.5 sm:flex-row sm:items-center sm:justify-end">
                {editError ? <p className="mr-auto text-sm text-destructive">{editError}</p> : null}
                <div className="flex justify-end gap-2">
                  <Button type="button" variant="outline" onClick={() => setEditingToken(null)}>
                    Cancel
                  </Button>
                  <Button
                    type="button"
                    disabled={pending || editPerms.length === 0}
                    onClick={saveEdit}
                  >
                    {pending ? "Saving…" : "Save permissions"}
                  </Button>
                </div>
              </DialogFooter>
            </div>
          </DialogContent>
        </Dialog>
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
      </CardContent>
    </Card>
  );
}
