"use client";

import { useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import {
  ALL_MCP_PERMISSIONS,
  DEFAULT_GLOBAL_MCP_PERMISSIONS,
  MCP_PERMISSION_GROUPS,
  type McpPermissionId,
  READ_ONLY_MCP_PERMISSIONS,
} from "@magnemite/db/mcp-permissions";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { cn } from "@/lib/utils";

/**
 * Hierarchical permission & sub-permission checkbox tree for Settings -> MCP.
 *
 * Used both for the global ceiling (Settings -> MCP) and for per-token
 * permissions (creating or editing a token). When `globalCeiling` is passed,
 * permissions that are currently off globally show a subtle "off globally"
 * indicator so operators immediately see the effective intersection.
 */
export function McpPermissionTree({
  selected,
  onChange,
  inputName,
  globalCeiling,
  disabled = false,
  compact = false,
}: {
  selected: readonly McpPermissionId[];
  onChange: (next: McpPermissionId[]) => void;
  /** When set, renders `<input type="hidden" name={inputName} value={id} />` for native FormData submission. */
  inputName?: string;
  /** Optional global allowed set — highlights sub-permissions currently blocked globally. */
  globalCeiling?: readonly McpPermissionId[];
  disabled?: boolean;
  compact?: boolean;
}) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const selectedSet = new Set<McpPermissionId>(selected);
  const ceilingSet = globalCeiling ? new Set<McpPermissionId>(globalCeiling) : null;

  const setOrdered = (nextSet: Set<McpPermissionId>) => {
    onChange(ALL_MCP_PERMISSIONS.filter((id) => nextSet.has(id)));
  };

  const toggleOne = (id: McpPermissionId) => {
    const next = new Set(selectedSet);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setOrdered(next);
  };

  const toggleGroup = (ids: readonly McpPermissionId[]) => {
    const allChecked = ids.every((id) => selectedSet.has(id));
    const next = new Set(selectedSet);
    if (allChecked) {
      for (const id of ids) next.delete(id);
    } else {
      for (const id of ids) next.add(id);
    }
    setOrdered(next);
  };

  const toggleCollapse = (groupId: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  };

  return (
    <div className="flex flex-col gap-3">
      {inputName
        ? selected.map((id) => <input key={id} type="hidden" name={inputName} value={id} />)
        : null}

      {!disabled ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 px-2.5 text-xs"
              onClick={() => onChange([...READ_ONLY_MCP_PERMISSIONS])}
            >
              Read-only
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 px-2.5 text-xs"
              onClick={() => onChange([...DEFAULT_GLOBAL_MCP_PERMISSIONS])}
            >
              Standard operator
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 px-2.5 text-xs"
              onClick={() => onChange([...ALL_MCP_PERMISSIONS])}
            >
              All ({ALL_MCP_PERMISSIONS.length})
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs text-muted-foreground"
              onClick={() => onChange([])}
            >
              Clear
            </Button>
          </div>
          <span className="font-mono text-xs text-muted-foreground">
            {selected.length}/{ALL_MCP_PERMISSIONS.length} selected
          </span>
        </div>
      ) : null}

      <div className="flex flex-col gap-2">
        {MCP_PERMISSION_GROUPS.map((group) => {
          const groupIds = group.permissions.map((p) => p.id);
          const count = groupIds.filter((id) => selectedSet.has(id)).length;
          const allChecked = count === groupIds.length;
          const someChecked = count > 0 && count < groupIds.length;
          const isCollapsed = collapsed.has(group.id);

          return (
            <div
              key={group.id}
              className="overflow-hidden rounded-lg border border-border bg-subtle/30"
            >
              <div className="flex items-center gap-2.5 bg-subtle/60 px-3 py-2">
                <Checkbox
                  id={`${inputName ?? "perm"}-group-${group.id}`}
                  checked={allChecked ? true : someChecked ? "indeterminate" : false}
                  onCheckedChange={() => toggleGroup(groupIds)}
                  disabled={disabled}
                  aria-label={`Toggle all ${group.label} permissions`}
                />
                <button
                  type="button"
                  onClick={() => toggleCollapse(group.id)}
                  className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left"
                >
                  <div className="min-w-0">
                    <span className="text-sm font-medium text-foreground">{group.label}</span>
                    {!compact ? (
                      <span className="ml-2 hidden text-xs text-muted-foreground sm:inline">
                        {group.description}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <span className="font-mono text-xs tabular-nums text-muted-foreground">
                      {count}/{groupIds.length}
                    </span>
                    {isCollapsed ? (
                      <ChevronRight className="h-4 w-4 text-muted-foreground" />
                    ) : (
                      <ChevronDown className="h-4 w-4 text-muted-foreground" />
                    )}
                  </div>
                </button>
              </div>

              {!isCollapsed ? (
                <div className="divide-y divide-border/50 px-3 py-1">
                  {group.permissions.map((perm) => {
                    const isChecked = selectedSet.has(perm.id);
                    const blockedGlobally = ceilingSet !== null && !ceilingSet.has(perm.id);
                    return (
                      <label
                        key={perm.id}
                        className={cn(
                          "flex items-start gap-2.5 py-2 pl-4",
                          disabled ? "cursor-default" : "cursor-pointer",
                        )}
                      >
                        <Checkbox
                          checked={isChecked}
                          onCheckedChange={() => toggleOne(perm.id)}
                          disabled={disabled}
                          className="mt-0.5"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-xs font-medium text-foreground">
                              {perm.label}
                            </span>
                            <code className="font-mono text-[10px] text-muted-foreground">
                              {perm.id}
                            </code>
                            {perm.readOnly ? (
                              <Badge variant="info" className="px-1.5 py-0 text-[10px]">
                                Read
                              </Badge>
                            ) : null}
                            {perm.highRisk ? (
                              <Badge variant="warning" className="px-1.5 py-0 text-[10px]">
                                High risk
                              </Badge>
                            ) : null}
                            {blockedGlobally ? (
                              <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                                Off globally
                              </Badge>
                            ) : null}
                          </div>
                          {!compact ? (
                            <p className="mt-0.5 text-xs text-muted-foreground">{perm.hint}</p>
                          ) : null}
                        </div>
                      </label>
                    );
                  })}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
