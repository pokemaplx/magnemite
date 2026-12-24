import { Fragment } from "react";
import { AppWindow } from "lucide-react";
import {
  NOTIFY_EVENT_IDS,
  type NotifyChannel,
  getHubSettings,
  getMcpSettings,
  getMonitorSettings,
  getNotifyRoutes,
  getNotifySettings,
  getRedroidSettings,
  parseNotifyChannels,
  prisma,
  resolveTokenPermissions,
} from "@magnemite/db";
import { requireUser } from "@/lib/session";
import { AppTargetCard, type FeedChoice } from "@/components/settings/app-target-card";
import { MonitoringSection, type MonitorRuleRow } from "@/components/settings/monitoring-section";
import { CreateAppTargetForm } from "@/components/settings/create-app-target-form";
import { GroupsSection } from "@/components/settings/groups-section";
import { HubSettingsForm } from "@/components/settings/hub-settings-form";
import { RedroidSettingsForm } from "@/components/settings/redroid-settings-form";
import { MonitorTuningCard } from "@/components/settings/monitor-tuning-cards";
import { NotificationsSection } from "@/components/settings/notifications-section";
import { MetricHistoryCard } from "@/components/settings/metric-history-card";
import { SettingsShell, type SettingsSection } from "@/components/settings/settings-shell";
import { SourcesSection } from "@/components/settings/sources-section";
import { EnrollmentSection } from "@/components/settings/enrollment-section";
import { AdbKeysCard } from "@/components/settings/adb-keys-card";
import { McpSection } from "@/components/settings/mcp-section";

export const dynamic = "force-dynamic";

/**
 * The probe out of a rule's `config` JSON.
 *
 * Defensive rather than trusting: this is operator input that has been through
 * a JSON column, and a rule with a malformed probe should render as one
 * without a probe rather than throwing the whole settings page.
 */
function readProbe(config: unknown): MonitorRuleRow["probe"] {
  const probe = (config as { probe?: Record<string, unknown> } | null)?.probe;
  if (!probe || typeof probe.target !== "string" || typeof probe.kind !== "string") return null;

  const num = (value: unknown, fallback: number | null) =>
    typeof value === "number" ? value : fallback;

  return {
    kind: probe.kind,
    target: probe.target,
    expect: typeof probe.expect === "string" ? probe.expect : null,
    lines: num(probe.lines, 200) ?? 200,
    failAt: num(probe.failAt, 1) ?? 1,
    successPattern: typeof probe.successPattern === "string" ? probe.successPattern : null,
    maxRatio: num(probe.maxRatio, null),
    maxAgeSeconds: num(probe.maxAgeSeconds, null),
    timeoutSeconds: num(probe.timeoutSeconds, 10) ?? 10,
  };
}

/**
 * A number out of a rule's `config` JSON, read as defensively as the probe.
 *
 * It exists because leaving it out was a quiet bug: the dialog falls back to
 * its own default when the prop is absent, so editing a rule whose floor was
 * 20 and pressing Save wrote 10 back — a threshold changed by opening a form
 * and agreeing with it.
 */
function readThreshold(config: unknown, key: string): number | null {
  const value = (config as Record<string, unknown> | null)?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export default async function SettingsPage() {
  const user = await requireUser();
  const canOperate = user.role !== "VIEWER";

  // Read before the rest so the MITM counts below can be asked per group: a
  // group's card says how many of *its* boxes report its MITM, which needs to
  // know what each group runs before it can count anything.
  const groups = await prisma.deviceGroup.findMany({
    orderBy: { name: "asc" },
    include: {
      _count: { select: { devices: true } },
      // What each group hands a box that joins it. Oldest first, which is the
      // order they were added and the only order that means anything -- the
      // scheduler decides when each rollout runs, so this list is a set.
      joinInstalls: {
        orderBy: { createdAt: "asc" },
        include: {
          appVersion: {
            select: {
              id: true,
              version: true,
              appTarget: { select: { packageName: true, displayName: true } },
            },
          },
        },
      },
    },
  });

  // Every cached build, for the picker. READY only, because that is what
  // `createRollout` accepts and the join install has no operator watching it
  // fail -- a container comes up when it comes up.
  const joinCandidates = await prisma.appVersion.findMany({
    where: { status: "READY" },
    select: {
      id: true,
      version: true,
      appTarget: { select: { packageName: true, displayName: true } },
    },
    orderBy: { discoveredAt: "desc" },
    take: 200,
  });
  const mitmNames = [
    ...new Set(
      groups.map((g) => g.mitmPackageName).filter((name): name is string => Boolean(name)),
    ),
  ];

  const [
    hubSettings,
    redroidSettings,
    monitorSettings,
    notifySettings,
    notifyRoutes,
    monitorRules,
    monitorCapable,
    targets,
    feeds,
    deviceCount,
    approvedByGroup,
    mitmReports,
    tokens,
    pushSubscriptionCount,
    mcpSettings,
    mcpTokens,
  ] = await Promise.all([
    getHubSettings(),
    getRedroidSettings(),
    getMonitorSettings(),
    getNotifySettings(),
    getNotifyRoutes(),
    prisma.monitorRule.findMany({
      orderBy: { position: "asc" },
      include: { steps: { orderBy: { atFailure: "asc" } } },
    }),
    // Boxes on an agent new enough to run the probes. A rule that appears to
    // do nothing is usually this, so the tab says it rather than leaving it
    // to be worked out.
    prisma.device.count({
      where: { kind: "BOX", approved: true, monitorReportedAt: { not: null } },
    }),
    // Manual uploads create a target of their own to hang the artifact off.
    // Those are a record of an upload, not configuration, so settings only
    // ever deals with the watched one.
    prisma.appTarget.findMany({
      where: { manual: false },
      orderBy: { displayName: "asc" },
      include: { sources: { select: { feedId: true } } },
    }),
    prisma.sourceFeed.findMany({
      orderBy: { priority: "asc" },
      include: { _count: { select: { versions: true } } },
    }),
    prisma.device.count({ where: { kind: "BOX", approved: true } }),
    // Approved boxes per group. `_count.devices` above counts every enrolled
    // box, and a push only ever reaches the approved ones — a group of five
    // with two still pending offered "Push to 5 boxes" and then wrote three.
    prisma.device.groupBy({
      by: ["groupId"],
      where: { kind: "BOX", approved: true },
      _count: { _all: true },
    }),
    // Which approved box in which group has answered for a MITM. Counted per
    // group rather than fleet-wide: every group's card showed the same number,
    // and with unapproved boxes in the numerator it could exceed its own
    // denominator. Narrow — only the packages some group actually declares.
    mitmNames.length === 0
      ? []
      : prisma.devicePackage.findMany({
          where: {
            installed: true,
            packageName: { in: mitmNames },
            device: { approved: true },
          },
          select: { packageName: true, device: { select: { groupId: true } } },
        }),
    prisma.enrollmentToken.findMany({ orderBy: { createdAt: "desc" } }),
    // Fleet-wide rather than this user's: the web push card answers "is anyone
    // getting these", which is the question an operator setting it up has.
    prisma.pushSubscription.count(),
    getMcpSettings(),
    prisma.mcpToken.findMany({ orderBy: { createdAt: "desc" } }),
  ]);

  const publicUrl = process.env.MAGNEMITE_PUBLIC_URL ?? "https://your.host";
  // MCP is served by the dashboard (`/api/mcp`), which on Coolify lives on its
  // own domain (`MAGNEMITE_DASHBOARD_URL`) separate from the box edge.
  const dashboardUrl = (
    process.env.MAGNEMITE_DASHBOARD_URL ||
    process.env.MAGNEMITE_PUBLIC_URL ||
    "http://localhost:3000"
  ).replace(/\/$/, "");
  const mcpEndpointUrl = `${dashboardUrl}/api/mcp`;
  const approvedCounts = new Map(approvedByGroup.map((row) => [row.groupId, row._count._all]));
  // Keyed by group and package together, so a box only counts for the group it
  // is in and only for the MITM that group declares.
  const reportingCounts = new Map<string, number>();
  for (const row of mitmReports) {
    if (!row.device.groupId) continue;
    const key = `${row.device.groupId} ${row.packageName}`;
    reportingCounts.set(key, (reportingCounts.get(key) ?? 0) + 1);
  }
  // Which targets each feed serves, and which of them it is the only source
  // for. Removing a feed unpairs it everywhere, and a target left with none is
  // never polled again — the sources section warns about exactly that.
  const targetsByFeed = new Map<string, string[]>();
  const soleSourceByFeed = new Map<string, string[]>();
  for (const target of targets) {
    for (const link of target.sources) {
      targetsByFeed.set(link.feedId, [
        ...(targetsByFeed.get(link.feedId) ?? []),
        target.displayName,
      ]);
      if (target.sources.length === 1) {
        soleSourceByFeed.set(link.feedId, [
          ...(soleSourceByFeed.get(link.feedId) ?? []),
          target.displayName,
        ]);
      }
    }
  }

  // The pickable sources, in the order the sources section lists them.
  const feedChoices: FeedChoice[] = feeds.map((feed) => ({
    id: feed.id,
    name: feed.name,
    enabled: feed.enabled,
  }));

  // Whether each channel would send anything, answered here rather than in
  // the cards: a VIEWER is not sent the credentials it is decided from. Web
  // push needs the keypair as well as the switch, and the keypair is the
  // environment's, not a setting.
  const vapidPublicKey = process.env.VAPID_PUBLIC_KEY || null;
  const channelReady: Record<NotifyChannel, boolean> = {
    discord: Boolean(notifySettings.discordWebhookUrl),
    ntfy: Boolean(notifySettings.ntfyUrl && notifySettings.ntfyTopic),
    webPush: notifySettings.webPushEnabled && vapidPublicKey !== null,
  };

  // Everything is still fetched in the one pass above — the shell only decides
  // which of these is on screen, so switching category costs no round trip.
  const sections: SettingsSection[] = [
    {
      id: "tuning",
      content: (
        <Fragment key="tuning">
          <HubSettingsForm settings={hubSettings} disabled={!canOperate} />
          {/* After the hub knobs and before monitoring: nothing here is
              measured against the heartbeat, so it does not belong in that
              conversation — but it is where the machines' pages send anyone
              asking why a machine fits no containers. */}
          <RedroidSettingsForm settings={redroidSettings} disabled={!canOperate} />
          {/* The monitoring knobs sit here rather than beside the rules: every
              one of them is measured against the heartbeat or the offline
              timeout in the card above, and a tab away each coupling had to be
              restated in a hint instead of being visible. */}
          <MonitorTuningCard settings={monitorSettings} disabled={!canOperate} />
          {/* Last of the three, because it is floored by numbers on both of the
              cards above — the heartbeat and the Rotom sync — and reads as a
              consequence of them rather than a knob of its own. */}
          <MetricHistoryCard
            settings={{
              metricsSampleSeconds: hubSettings.metricsSampleSeconds,
              metricsRetentionDays: hubSettings.metricsRetentionDays,
              rotomSampleSeconds: hubSettings.rotomSampleSeconds,
              rotomRetentionDays: hubSettings.rotomRetentionDays,
              connectionRetentionDays: hubSettings.connectionRetentionDays,
              heartbeatSeconds: hubSettings.heartbeatSeconds,
              rotomSyncSeconds: monitorSettings.rotomSyncSeconds,
            }}
            disabled={!canOperate}
          />
          {/* Where alerts go used to follow here. It is the Notifications tab
              now, with everything else the fleet announces. */}
        </Fragment>
      ),
    },
    {
      id: "monitoring",
      count: monitorRules.filter((rule) => rule.enabled).length,
      content: (
        <MonitoringSection
          key="monitoring"
          settings={monitorSettings}
          rules={monitorRules.map((rule) => ({
            id: rule.id,
            name: rule.name,
            enabled: rule.enabled,
            signal: rule.signal,
            packageName: rule.packageName,
            groupId: rule.groupId,
            threshold: rule.threshold,
            cooldownSeconds: rule.cooldownSeconds,
            windowStart: rule.windowStart,
            windowEnd: rule.windowEnd,
            notifyLevel: rule.notifyLevel,
            notifyChannels: parseNotifyChannels(rule.notifyChannels),
            notifyRecovery: rule.notifyRecovery,
            // The probe half of the config, read defensively: it is operator
            // input that has been through a JSON column.
            probe: readProbe(rule.config),
            // The two thresholds live beside the probe rather than inside it,
            // because nothing runs anywhere to answer them.
            minFreePercent: readThreshold(rule.config, "minFreePercent"),
            maxTempC: readThreshold(rule.config, "maxTempC"),
            steps: rule.steps.map((step) => ({
              atFailure: step.atFailure,
              action: step.action,
              command: step.command,
            })),
          }))}
          groups={groups.map((group) => ({ id: group.id, name: group.name }))}
          deviceCount={deviceCount}
          capableCount={monitorCapable}
          disabled={!canOperate}
        />
      ),
    },
    {
      id: "notifications",
      // Channels set up — the number that answers "will anything arrive".
      count: Object.values(channelReady).filter(Boolean).length,
      content: (
        <NotificationsSection
          key="notifications"
          settings={{
            // A VIEWER may see that a channel is set up; the credentials are
            // not theirs. `disabled` on a field would not stop the value
            // reaching their browser in the flight payload, so they are
            // blanked here — the topic too, because on ntfy.sh knowing it is
            // enough to read every message.
            discordWebhookUrl: canOperate ? notifySettings.discordWebhookUrl : "",
            discordMentionRoleId: notifySettings.discordMentionRoleId,
            ntfyUrl: notifySettings.ntfyUrl,
            ntfyTopic: canOperate ? notifySettings.ntfyTopic : "",
            ntfyToken: canOperate ? notifySettings.ntfyToken : "",
            webPushEnabled: notifySettings.webPushEnabled,
            alertDedupeMinutes: notifySettings.alertDedupeMinutes,
          }}
          ready={channelReady}
          routes={NOTIFY_EVENT_IDS.map((id) => ({ id, channels: notifyRoutes[id] }))}
          vapidPublicKey={vapidPublicKey}
          subscribedCount={pushSubscriptionCount}
          disabled={!canOperate}
        />
      ),
    },
    {
      id: "apps",
      count: targets.length,
      content: (
        <Fragment key="apps">
          {/* Nothing configured yet used to render a greyed-out card headed
              "App target", standing in for a thing that does not exist — a
              form nobody could submit, above the form they were meant to use.
              The add form below is the whole tab now; a role that cannot add
              one gets a line saying so, because for them the tab is empty. */}
          {targets.length === 0 && !canOperate ? (
            <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-border px-6 py-12 text-center">
              <AppWindow className="h-6 w-6 text-muted-foreground" />
              <p className="max-w-md text-sm text-muted-foreground">
                No app target yet. Nothing is being tracked for new versions, and no rollout can be
                started until somebody with operator access adds one.
              </p>
            </div>
          ) : null}

          {targets.map((target) => (
            <AppTargetCard
              key={target.id}
              target={{
                id: target.id,
                displayName: target.displayName,
                packageName: target.packageName,
                autoUpdateEnabled: target.autoUpdateEnabled,
                autoApprove: target.autoApprove,
                canaryCount: target.canaryCount,
                soakMinutes: target.soakMinutes,
                retryBackoffSeconds: target.retryBackoffSeconds,
                updateCooldownMinutes: target.updateCooldownMinutes,
                maxAttempts: target.maxAttempts,
                windowStart: target.windowStart,
                windowEnd: target.windowEnd,
                sourceIds: target.sources.map((link) => link.feedId),
              }}
              feeds={feedChoices}
              disabled={!canOperate}
            />
          ))}

          {canOperate ? <CreateAppTargetForm feeds={feedChoices} /> : null}
        </Fragment>
      ),
    },
    {
      id: "sources",
      count: feeds.length,
      content: (
        <SourcesSection
          key="sources"
          feeds={feeds.map((feed) => ({
            id: feed.id,
            name: feed.name,
            indexUrl: feed.indexUrl,
            baseUrl: feed.baseUrl,
            enabled: feed.enabled,
            priority: feed.priority,
            pollMinutes: feed.pollMinutes,
            versionCount: feed._count.versions,
            targetCount: targetsByFeed.get(feed.id)?.length ?? 0,
            orphanedTargets: soleSourceByFeed.get(feed.id) ?? [],
          }))}
          disabled={!canOperate}
        />
      ),
    },
    {
      id: "groups",
      count: groups.length,
      content: (
        <GroupsSection
          key="groups"
          candidates={joinCandidates.map((build) => ({
            id: build.id,
            packageName: build.appTarget.packageName,
            displayName: build.appTarget.displayName,
            version: build.version,
          }))}
          groups={groups.map((g) => ({
            id: g.id,
            name: g.name,
            preInstallHook: g.preInstallHook,
            postInstallHook: g.postInstallHook,
            maxConcurrency: g.maxConcurrency,
            deviceCount: g._count.devices,
            // What a push can actually reach, which is what its button counts.
            approvedCount: approvedCounts.get(g.id) ?? 0,
            mitmPackageName: g.mitmPackageName,
            mitmLabel: g.mitmLabel,
            mitmConfigPath: g.mitmConfigPath,
            // A VIEWER may see that a config exists; the bearer tokens inside
            // it are not theirs to have. `disabled` on the field would not stop
            // the value reaching their browser in the flight payload, so it is
            // blanked here instead.
            mitmConfig: canOperate ? g.mitmConfig : null,
            hasMitmConfig: Boolean(g.mitmConfig),
            joinInstalls: g.joinInstalls.map((row) => ({
              id: row.id,
              appVersionId: row.appVersion.id,
              packageName: row.appVersion.appTarget.packageName,
              displayName: row.appVersion.appTarget.displayName,
              version: row.appVersion.version,
            })),
            // How many of this group's boxes have answered for it, which is
            // the difference between "nothing has it installed" and "nobody
            // has reported yet".
            reporting: g.mitmPackageName
              ? (reportingCounts.get(`${g.id} ${g.mitmPackageName}`) ?? 0)
              : 0,
          }))}
          disabled={!canOperate}
        />
      ),
    },
    {
      id: "enrollment",
      // Revoked tokens stay in the table as history; the count is what a box
      // could still enrol with today.
      count: tokens.filter((t) => !t.revoked).length,
      content: (
        // Two cards in one section, because they are two halves of the same
        // job: a token says a box may join, and an adb key is what lets the
        // hub reach it to hand that token over.
        <Fragment key="enrollment">
          <EnrollmentSection
            tokens={tokens.map((t) => ({
              id: t.id,
              label: t.label,
              prefix: t.prefix,
              kind: t.kind,
              autoApprove: t.autoApprove,
              uses: t.uses,
              maxUses: t.maxUses,
              revoked: t.revoked,
              createdAt: t.createdAt.toISOString(),
            }))}
            publicUrl={publicUrl}
            disabled={!canOperate}
          />
          <AdbKeysCard />
        </Fragment>
      ),
    },
    {
      id: "mcp",
      // Active tokens while the server is on; 0 while off so the rail reflects
      // whether anything can actually connect right now.
      count: mcpSettings.enabled ? mcpTokens.filter((t) => !t.revoked).length : 0,
      content: (
        <McpSection
          key="mcp"
          settings={mcpSettings}
          tokens={mcpTokens.map((t) => ({
            id: t.id,
            label: t.label,
            prefix: t.prefix,
            scope: t.scope,
            permissions: resolveTokenPermissions(t.scope, t.permissions),
            revoked: t.revoked,
            useCount: t.useCount,
            lastUsedAt: t.lastUsedAt?.toISOString() ?? null,
            createdAt: t.createdAt.toISOString(),
          }))}
          endpointUrl={mcpEndpointUrl}
          disabled={!canOperate}
        />
      ),
    },
  ];

  return <SettingsShell sections={sections} />;
}
