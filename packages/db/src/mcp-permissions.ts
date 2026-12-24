/**
 * Granular MCP permission catalog shared by the hub (enforcement), the
 * dashboard (checkbox trees in Settings -> MCP), and the database package
 * (defaults and backwards-compatible resolution for legacy tokens).
 *
 * Pure data and helpers — imports nothing from Prisma so client components can
 * import `@magnemite/db/mcp-permissions` directly.
 */

export type McpPermissionItem = {
  id: McpPermissionId;
  label: string;
  hint: string;
  /** Included in the Read-only preset and never writes to the fleet. */
  readOnly?: boolean;
  /** Highlighted with a warning badge in Settings -> MCP. */
  highRisk?: boolean;
};

export type McpPermissionGroup = {
  id: "devices" | "rollouts" | "monitoring" | "hosts" | "schedules";
  label: string;
  description: string;
  permissions: readonly McpPermissionItem[];
};

export const MCP_PERMISSION_IDS = [
  "devices.read",
  "devices.manage",
  "devices.maintenance",
  "devices.diagnostics",
  "devices.reboot",
  "devices.exec",
  "rollouts.read",
  "rollouts.deploy",
  "rollouts.versions",
  "rollouts.config_read",
  "rollouts.config_push",
  "monitoring.read",
  "monitoring.manage",
  "monitoring.rotom",
  "hosts.read",
  "hosts.scale",
  "schedules.read",
  "schedules.manage",
  "schedules.run",
] as const;

export type McpPermissionId = (typeof MCP_PERMISSION_IDS)[number];

export const MCP_PERMISSION_GROUPS: readonly McpPermissionGroup[] = [
  {
    id: "devices",
    label: "Fleet & devices",
    description: "Inspect boxes, change metadata, run diagnostics, reboot, or execute shell.",
    permissions: [
      {
        id: "devices.read",
        label: "Read fleet & device metrics",
        hint: "Fleet summary, live health, list/inspect devices, groups (without secrets), and metric history.",
        readOnly: true,
      },
      {
        id: "devices.manage",
        label: "Manage device metadata & approvals",
        hint: "Approve or unapprove boxes, rename devices, assign groups, and edit notes.",
      },
      {
        id: "devices.maintenance",
        label: "Maintenance windows",
        hint: "Put boxes into maintenance (stop scanner) and release them (restart scanner).",
      },
      {
        id: "devices.diagnostics",
        label: "Screenshots & log bundles",
        hint: "Capture live PNG screenshots and request diagnostic logcat zips from online boxes.",
      },
      {
        id: "devices.reboot",
        label: "Reboot boxes",
        hint: "Reboot boxes via agent or Rotom. Linux hosts are always refused.",
      },
      {
        id: "devices.exec",
        label: "Root shell execution",
        hint: "Run arbitrary root shell commands on boxes and hosts via exec_device (and SHELL schedules).",
        highRisk: true,
      },
    ],
  },
  {
    id: "rollouts",
    label: "Rollouts, builds & configs",
    description:
      "Read rollout history, deploy builds, manage version feeds, and handle MITM configs.",
    permissions: [
      {
        id: "rollouts.read",
        label: "Read rollouts, versions & audit log",
        hint: "List/inspect rollouts, jobs, app builds, and audit logs.",
        readOnly: true,
      },
      {
        id: "rollouts.deploy",
        label: "Create & manage rollouts",
        hint: "Start rollouts, resume/cancel rollouts, and retry or cancel individual jobs.",
      },
      {
        id: "rollouts.versions",
        label: "Manage feeds & cached builds",
        hint: "Poll version feeds, cache builds onto the hub, approve/unapprove versions, and prune artifacts.",
      },
      {
        id: "rollouts.config_read",
        label: "Preview MITM configs",
        hint: "Render a box's MITM config file (contains scanner credentials; always audited).",
      },
      {
        id: "rollouts.config_push",
        label: "Push MITM configs",
        hint: "Write MITM configs onto boxes and restart their scanner.",
      },
    ],
  },
  {
    id: "monitoring",
    label: "Monitoring & Rotom",
    description: "Inspect rules and faults, toggle rules, and control Rotom-matched boxes.",
    permissions: [
      {
        id: "monitoring.read",
        label: "Read rules & monitor events",
        hint: "Inspect configured monitoring rules, active failure states, and recent events.",
        readOnly: true,
      },
      {
        id: "monitoring.manage",
        label: "Manage monitoring rules",
        hint: "Enable or disable monitoring rules and trigger immediate evaluation passes.",
      },
      {
        id: "monitoring.rotom",
        label: "Rotom sync & control",
        hint: "Trigger Rotom syncs and run non-reboot actions (restart, enable, disable, disconnect).",
      },
    ],
  },
  {
    id: "hosts",
    label: "Redroid machines",
    description: "Inspect Linux Redroid hosts and scale or converge their containers.",
    permissions: [
      {
        id: "hosts.read",
        label: "Read hosts & instances",
        hint: "List/inspect Redroid machines, specs, capacity, and container instances.",
        readOnly: true,
      },
      {
        id: "hosts.scale",
        label: "Scale, adopt & converge hosts",
        hint: "Change instance counts, add instances, override workers/RAM, adopt hosts, and converge compose.",
      },
    ],
  },
  {
    id: "schedules",
    label: "Schedules",
    description: "Inspect, manage, and manually trigger scheduled fleet actions.",
    permissions: [
      {
        id: "schedules.read",
        label: "Read schedules & run history",
        hint: "List/inspect schedules, upcoming run times, and per-target run results.",
        readOnly: true,
      },
      {
        id: "schedules.manage",
        label: "Create, edit & pause schedules",
        hint: "Create, edit, enable/disable, pause all, or delete schedules. Also requires the underlying action's permission (e.g. devices.exec for SHELL).",
      },
      {
        id: "schedules.run",
        label: "Run now & stop runs",
        hint: "Trigger an immediate schedule run or stop an in-flight run. Also requires the underlying action's permission.",
      },
    ],
  },
];

const KNOWN_SET = new Set<string>(MCP_PERMISSION_IDS);

export const ALL_MCP_PERMISSIONS: readonly McpPermissionId[] = [...MCP_PERMISSION_IDS];

export const READ_ONLY_MCP_PERMISSIONS: readonly McpPermissionId[] = MCP_PERMISSION_GROUPS.flatMap(
  (group) => group.permissions.filter((p) => p.readOnly).map((p) => p.id),
);

/**
 * Default global ceiling when Settings -> MCP has not saved a custom matrix:
 * everything except arbitrary root shell execution.
 */
export const DEFAULT_GLOBAL_MCP_PERMISSIONS: readonly McpPermissionId[] = MCP_PERMISSION_IDS.filter(
  (id) => id !== "devices.exec",
);

const READ_ONLY_SET = new Set<McpPermissionId>(READ_ONLY_MCP_PERMISSIONS);

const META_BY_ID = new Map<McpPermissionId, McpPermissionItem>(
  MCP_PERMISSION_GROUPS.flatMap((group) => group.permissions.map((item) => [item.id, item])),
);

export function isMcpPermissionId(value: unknown): value is McpPermissionId {
  return typeof value === "string" && KNOWN_SET.has(value);
}

export function isReadOnlyPermission(id: McpPermissionId): boolean {
  return READ_ONLY_SET.has(id);
}

export function permissionLabel(id: McpPermissionId): string {
  return META_BY_ID.get(id)?.label ?? id;
}

/**
 * Parses a JSON array of permission ids in canonical catalog order, dropping
 * unknown entries. Returns `null` when the input is not an array (e.g. null /
 * legacy token with no explicit list).
 */
export function parseMcpPermissions(value: unknown): McpPermissionId[] | null {
  if (!Array.isArray(value)) return null;
  const chosen = new Set(value.filter(isMcpPermissionId));
  return MCP_PERMISSION_IDS.filter((id) => chosen.has(id));
}

/**
 * Resolves the effective permission list for a token. Legacy tokens created
 * before per-token checkboxes have `permissions: null` and derive their list
 * from `scope` cleanly.
 */
export function resolveTokenPermissions(
  scope: "READ_ONLY" | "OPERATOR",
  explicit: unknown,
): McpPermissionId[] {
  const parsed = parseMcpPermissions(explicit);
  if (parsed !== null) return parsed;
  return scope === "OPERATOR" ? [...ALL_MCP_PERMISSIONS] : [...READ_ONLY_MCP_PERMISSIONS];
}

/**
 * Resolves the global allowed permissions from `mcp.` settings. If `permissions`
 * has never been saved explicitly (empty sentinel vs populated), or for older
 * rows that only wrote the 4 legacy booleans, respects the booleans.
 */
export function resolveGlobalPermissions(settings: {
  permissions?: readonly string[] | null;
  allowShellExec: boolean;
  allowReboot: boolean;
  allowRollouts: boolean;
  allowHostScaling: boolean;
}): McpPermissionId[] {
  if (Array.isArray(settings.permissions)) {
    const chosen = new Set(settings.permissions.filter(isMcpPermissionId));
    return MCP_PERMISSION_IDS.filter((id) => chosen.has(id));
  }
  return MCP_PERMISSION_IDS.filter((id) => {
    if (id === "devices.exec") return settings.allowShellExec;
    if (id === "devices.reboot") return settings.allowReboot;
    if (id === "rollouts.deploy" || id === "rollouts.versions" || id === "rollouts.config_push") {
      return settings.allowRollouts;
    }
    if (id === "hosts.scale") return settings.allowHostScaling;
    return true;
  });
}

/** Keeps the 4 legacy boolean columns in sync with the granular list. */
export function deriveLegacyGuardrails(permissions: readonly McpPermissionId[]): {
  allowShellExec: boolean;
  allowReboot: boolean;
  allowRollouts: boolean;
  allowHostScaling: boolean;
} {
  const set = new Set(permissions);
  return {
    allowShellExec: set.has("devices.exec"),
    allowReboot: set.has("devices.reboot"),
    allowRollouts:
      set.has("rollouts.deploy") || set.has("rollouts.versions") || set.has("rollouts.config_push"),
    allowHostScaling: set.has("hosts.scale"),
  };
}

/** Classifies a token's permission list for concise display in tables. */
export function describeTokenPermissionPreset(
  permissions: readonly McpPermissionId[],
): "read-only" | "operator" | "custom" {
  const set = new Set(permissions);
  if (
    set.size === READ_ONLY_MCP_PERMISSIONS.length &&
    READ_ONLY_MCP_PERMISSIONS.every((id) => set.has(id))
  ) {
    return "read-only";
  }
  if (set.size === ALL_MCP_PERMISSIONS.length && ALL_MCP_PERMISSIONS.every((id) => set.has(id))) {
    return "operator";
  }
  return "custom";
}
