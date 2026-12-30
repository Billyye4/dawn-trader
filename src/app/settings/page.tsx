import type { Metadata } from "next";
import Link from "next/link";
import { connection } from "next/server";
import { Fragment, Suspense, type ReactNode } from "react";
import { Panel } from "@/components/screen";
import { ThemeSwitcher } from "@/components/ThemeSwitcher";
import { ALERT_KINDS, ALERT_LABEL, isAlertKind, OPTIONAL_KINDS } from "@/lib/alerts/kinds";
import { loadPreferences } from "@/lib/alerts/preferences";
import { dayTradeActivity } from "@/lib/checklist/day-trades";
import { loadOrders } from "@/lib/checklist/dry-run";
import {
  currentValues, effectiveOverrides, formatEt, formatLimit, LIMIT_KEYS, LIMIT_META, pendingChanges, toDisplay, isLimitKey, type LimitKey, type Unit,
} from "@/lib/checklist/limit-edits";
import { loadLimitChanges } from "@/lib/checklist/limit-store";
import { ceilingsFrom, DEFAULT_LIMITS, resolveLimits } from "@/lib/checklist/limits";
import { db } from "@/lib/db";
import { env } from "@/lib/env";
import { ownSales } from "@/lib/execution/activity";
import { canSendOrders } from "@/lib/execution/make-broker";
import { etWhen, money } from "@/lib/format";
import { readPretendCents } from "@/lib/agent/pretend-cookie";
import { exitsText, readKillSwitch, SOURCE_TEXT } from "@/lib/kill-switch";
import { getReserve } from "@/lib/reserve";
import { pinStatus } from "@/lib/security/pin";
import { isSettingsTab, SETTINGS_TAB_LABEL, SETTINGS_TABS, settingsHref, type SettingsTab } from "@/lib/settings-tabs";
import { themeShares } from "@/lib/stock-themes/changes";
import { loadThemes } from "@/lib/stock-themes/store";
import { AlertsForm, type AlertRow } from "./AlertsForm";
import { KillSwitchForm } from "./KillSwitchForm";
import { LimitsForm, type LimitRow } from "./LimitsForm";
import { PinForm } from "./PinForm";
import { PretendForm } from "./PretendForm";
import { ReserveForm } from "./ReserveForm";
import { StockThemes } from "./StockThemes";

export const metadata: Metadata = { title: "Settings · Dawn" };

const LATER = [
  { name: "Auto-trading", phase: "phase 5", what: "Off by default, with its own limits and track-record requirement." },
  { name: "Trading hours", phase: "phase 5", what: "Which sessions new entries may use. Exits run in every session." },
];

const TAB_CONTENT: Record<SettingsTab, () => ReactNode> = { general: General, safety: Safety, limits: Limits, themes: Themes };

export default function SettingsPage({ searchParams }: PageProps<"/settings">) {
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-[40px] leading-none font-light tracking-tight">Settings</h1>
      <Suspense fallback={<Categories current={null} />}>
        <Category searchParams={searchParams} />
      </Suspense>
    </div>
  );
}

async function Category({ searchParams }: { searchParams: PageProps<"/settings">["searchParams"] }) {
  const { tab } = await searchParams;
  const current = isSettingsTab(tab) ? tab : "general";
  const Content = TAB_CONTENT[current];
  return (
    <>
      <Categories current={current} />
      {/* The key drops the old category's fields, so a typed PIN never stays behind. */}
      <Fragment key={current}><Content /></Fragment>
    </>
  );
}

function Categories({ current }: { current: SettingsTab | null }) {
  return (
    <nav aria-label="Settings" className="flex flex-wrap gap-2">
      {SETTINGS_TABS.map((t) => (
        <Link
          key={t}
          href={settingsHref(t)}
          aria-current={t === current ? "page" : undefined}
          className={`inline-flex h-10 items-center rounded-full px-4 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring ${t === current ? "bg-accent text-foreground" : "text-foreground/80 hover:bg-accent/60"}`}
        >
          {SETTINGS_TAB_LABEL[t]}
        </Link>
      ))}
    </nav>
  );
}

function General() {
  return (
    <>
      <Panel title="Appearance" labelledBy="appearance">
        <p className="text-sm text-muted-foreground">
          Saved in this browser and applied before the page paints.
        </p>
        <ThemeSwitcher />
      </Panel>
      <Panel title="Cash reserve" labelledBy="reserve">
        <p className="text-sm leading-relaxed text-muted-foreground">
          Cash kept back for your Claude subscription. Today shows it and reminds you before the billing day to
          withdraw it in the Robinhood app; Dawn never moves money. From phase 5, orders can never spend it.
        </p>
        <Suspense fallback={<p className="text-sm text-muted-foreground">Loading…</p>}>
          <Reserve />
        </Suspense>
      </Panel>
      <Panel title="Dollar scoring" labelledBy="pretend">
        <p className="text-sm leading-relaxed text-muted-foreground">
          Today and Agent show what the agent&apos;s picks would have made with this much pretend money in each one. It only
          changes that display: never what the agent picks, your risk limits, or an order. Changing it recalculates past
          figures too. Saved in this browser.
        </p>
        <Suspense fallback={<p className="text-sm text-muted-foreground">Loading…</p>}>
          <Pretend />
        </Suspense>
      </Panel>
      <Panel title="Coming later" labelledBy="later">
        <ul className="flex flex-col gap-3 text-sm">
          {LATER.map((s) => (
            <li key={s.name} className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <strong className="font-medium">{s.name}</strong>
              <span className="text-muted-foreground">{s.what}</span>
              <span className="ml-auto rounded-full bg-accent px-2.5 py-0.5 text-xs">{s.phase}</span>
            </li>
          ))}
        </ul>
      </Panel>
    </>
  );
}

function Safety() {
  return (
    <>
      <Panel title="Kill switch" labelledBy="kill-switch">
        <p className="text-sm leading-relaxed text-muted-foreground">
          While it&apos;s on, no agent run starts and one already going saves no suggestions. Prices, your portfolio, the
          unknown-order check and backups carry on, and any buy order still waiting to fill is cancelled. Dawn turns it on by
          itself if an order it didn&apos;t place shows up, or if something unexpected happens while sending one. To turn it on, use the red button at the top of any page.
        </p>
        <Suspense fallback={<p className="text-sm text-muted-foreground">Loading…</p>}>
          <KillSwitchState />
        </Suspense>
      </Panel>
      <Panel title="PIN" labelledBy="pin">
        <p className="text-sm leading-relaxed text-muted-foreground">
          Needed to approve an order, turn the kill switch off, raise a risk limit, or move a stock to another theme. 6 to 12
          digits. Five wrong tries lock it for 15 minutes. If you forget it, clear it from a terminal on this computer
          with <code>npm run pin:reset -- --yes</code>.
        </p>
        <Suspense fallback={<p className="text-sm text-muted-foreground">Loading…</p>}>
          <Pin />
        </Suspense>
      </Panel>
      <Panel title="Notifications" labelledBy="notifications">
        <p className="text-sm leading-relaxed text-muted-foreground">
          Windows alerts, sent by the worker. They never show amounts, symbols or account details, and nothing leaves this
          PC. Windows names the sender &ldquo;Windows PowerShell&rdquo;. Do Not Disturb hides them, and none can appear while
          the PC sleeps or the worker is stopped.
        </p>
        <Suspense fallback={<p className="text-sm text-muted-foreground">Loading…</p>}>
          <Notifications />
        </Suspense>
      </Panel>
      <Panel title="Backups" labelledBy="backups">
        <p className="text-sm leading-relaxed text-muted-foreground">
          The worker backs up the database each night and checks once a week that a backup restores. Today&apos;s
          health panel shows when each last ran. To back up or check by hand, run <code>npm run backup</code>.
        </p>
      </Panel>
    </>
  );
}

function Limits() {
  return (
    <>
      <Panel title="Risk limits" labelledBy="limits">
        <p className="text-sm leading-relaxed text-muted-foreground">
          The limits the phase 5 checklist enforces on every order; the inbox dry run uses them too. Lowering risk applies at
          once. Raising it needs your PIN and takes effect at the next regular-session open, so a riskier change never lands
          mid-session. Every change is kept below.
        </p>
        <Suspense fallback={<p className="text-sm text-muted-foreground">Loading…</p>}>
          <RiskLimits />
        </Suspense>
      </Panel>
    </>
  );
}

function Themes() {
  return (
    <>
      <Panel title="Stock themes" labelledBy="stock-themes">
        <p className="text-sm leading-relaxed text-muted-foreground">
          Stocks in one theme tend to fall together, so the checklist refuses a buy that would take a theme over
          &ldquo;Largest stock theme&rdquo; in Risk limits. The starting list is a judgment of what each company does, checked
          against how its price moved over the past year, and it can go out of date. Correct it here. Selling is never
          blocked, and shares are from Dawn&apos;s last account reading.
        </p>
        <Suspense fallback={<p className="text-sm text-muted-foreground">Loading…</p>}>
          <StockThemes />
        </Suspense>
      </Panel>
    </>
  );
}

async function Reserve() {
  // Read the database on every request, not once at build time.
  await connection();
  const r = await getReserve(db);
  const amount = r.amountCents % 100 === 0 ? String(r.amountCents / 100) : (r.amountCents / 100).toFixed(2);
  return <ReserveForm amount={amount} dueDay={r.dueDay} remindDays={r.remindDays} />;
}

async function Pretend() {
  const cents = await readPretendCents();
  return <PretendForm amount={cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2)} />;
}

async function Pin() {
  await connection();
  const { set } = await pinStatus(db, new Date());
  return (
    <>
      <p className="text-sm" data-testid="pin-state">{set ? "A PIN is set." : "No PIN yet."}</p>
      <PinForm pinSet={set} />
    </>
  );
}

async function KillSwitchState() {
  await connection();
  const now = new Date();
  const s = await readKillSwitch(db);
  if (s.on && s.since === null) return <p role="alert" className="rounded-2xl bg-loss/12 px-4 py-3 text-sm">{SOURCE_TEXT.unreadable}</p>;
  const [pin, history] = await Promise.all([pinStatus(db, now), db.killSwitchChange.findMany({ orderBy: { id: "desc" }, take: 10 })]);
  const by: Record<string, string> = { you: "by you", terminal: "from a terminal", "unknown-order": "by Dawn, for an order it didn't place", "order-problem": "by Dawn, for a problem with an order" };
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm" data-testid="kill-switch-state">
        {s.on ? <><strong className="font-medium text-loss">{s.exitsHalted ? "On, everything halted," : "On"}</strong> since {etWhen(s.since!, now)}. {SOURCE_TEXT[s.source!]} {exitsText(s, canSendOrders(env))}</> : <><strong className="font-medium">Off</strong>.</>}
      </p>
      {s.on && <KillSwitchForm pinSet={pin.set} />}
      {history.length > 0 && (
        <div className="flex flex-col gap-2">
          <h3 className="text-sm font-medium">Recent changes</h3>
          <ul className="flex flex-col gap-1 text-sm">
            {history.map((h) => (
              <li key={h.id} className="flex flex-wrap gap-x-2">
                <span className="text-muted-foreground">{etWhen(h.at, now)}</span>
                <span>{h.haltsExits ? "Everything halted" : `Turned ${h.on ? "on" : "off"}`} {by[h.source] ?? h.source}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

async function Notifications() {
  await connection();
  const now = new Date();
  const [preferences, recent] = await Promise.all([loadPreferences(db), db.alert.findMany({ orderBy: { id: "desc" }, take: 5 })]);
  const rows: AlertRow[] = ALERT_KINDS.map((kind) => {
    const optional = OPTIONAL_KINDS.find((k) => k === kind);
    return { kind, ...ALERT_LABEL[kind], on: optional ? preferences[optional].on : true, fixed: !optional };
  });
  return (
    <div className="flex flex-col gap-5">
      <AlertsForm rows={rows} />
      <p className="text-sm text-muted-foreground">
        Windows also checks every 10 minutes whether the worker is on, starts it again if it ended by itself, and always shows an alert. <code>npm.cmd run worker:task</code> says whether that check is set up.
      </p>
      <div className="flex flex-col gap-2">
        <h3 className="text-sm font-medium">Recent alerts</h3>
        {recent.length === 0 ? (
          <p className="text-sm text-muted-foreground">None yet.</p>
        ) : (
          <ul className="flex flex-col gap-1 text-sm">
            {recent.map((a) => (
              <li key={a.id} className="flex flex-wrap gap-x-2">
                <span className="text-muted-foreground">{etWhen(a.createdAt, now)}</span>
                <span>{isAlertKind(a.kind) ? ALERT_LABEL[a.kind].label : a.kind}</span>
                {!a.shownAt && <span className="text-loss">not shown: {a.error ?? "still sending"}</span>}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

const AFFIX: Record<Unit, { prefix?: string; suffix?: string }> = {
  dollars: { prefix: "$" },
  percent: { suffix: "%" },
  multiple: { suffix: "×" },
  ratio: { suffix: "to 1" },
  count: {},
  days: { suffix: "days" },
  minutes: { suffix: "minutes" },
  seconds: { suffix: "seconds" },
};

async function RiskLimits() {
  await connection();
  const now = new Date();
  const [changes, pin, snapshot, orders, sold, themes] = await Promise.all([
    loadLimitChanges(db),
    pinStatus(db, now),
    db.portfolioSnapshot.findFirst({ orderBy: { ts: "desc" }, include: { positions: true } }),
    loadOrders(db, [{ priceObservedAt: now }]),
    ownSales(db, now, now),
    loadThemes(db, now),
  ]);
  const current = currentValues(changes, now);
  const resolved = resolveLimits(effectiveOverrides(changes, now));
  const pending = new Map(pendingChanges(changes, now).map((p) => [p.key, p]));
  const ceilings = ceilingsFrom(env);

  // Use now, where Dawn can already measure it.
  const held = snapshot ? snapshot.positions.filter((p) => p.quantity > 0).length : null;
  const shares = snapshot && themeShares(snapshot.positions, snapshot.accountValue, themes);
  const largest = shares?.themes.reduce((a, b) => (b.bps > a.bps ? b : a));
  const ordersDay = orders.filter((o) => o.createdAt.getTime() >= now.getTime() - 86_400_000).length;
  const usage: Partial<Record<LimitKey, string>> = {
    maxSymbolsHeld: held === null ? "No account snapshot yet." : `Now: ${held} held.`,
    maxThemeBps: !largest ? "No account snapshot yet." : largest.bps === 0 ? "Now: no theme is held." : `Now: ${largest.name} is the largest, at ${largest.bps / 100}%.`,
    maxDayTrades: `Now: ${dayTradeActivity(orders, now).count} in the last 5 trading days.`,
    maxOrdersPer24h: `Now: ${ordersDay} in the agentic account in the last 24 hours.`,
    maxDailyLossBps: `Now: ${money(sold.lost24hCents / 100)} lost on Dawn's sales in the last 24 hours.`,
  };
  const capped = (key: LimitKey) =>
    ceilings && (key === "maxOrderCents" || key === "autoMaxOrderCents") && current[key] > ceilings.maxOrderCents
      ? `Capped at the .env ceiling of ${formatLimit(key, ceilings.maxOrderCents)}.`
      : null;

  const rows: LimitRow[] = LIMIT_KEYS.map((key) => {
    const meta = LIMIT_META[key];
    const p = pending.get(key);
    const note = [usage[key], capped(key)].filter(Boolean).join(" ");
    return {
      key, label: meta.label, help: meta.help, group: meta.group, current: current[key],
      shown: toDisplay(key, current[key]), ...AFFIX[meta.unit],
      defaultShown: toDisplay(key, DEFAULT_LIMITS[key]), defaultText: formatLimit(key, DEFAULT_LIMITS[key]),
      pending: p ? { id: p.id, text: `${formatLimit(key, p.newValue)} from ${formatEt(p.effectiveAt)}` } : null,
      note: note || null,
    };
  });
  const recent = [...changes].sort((a, b) => b.id - a.id).slice(0, 10);
  const statusOf = (c: (typeof changes)[number]) =>
    c.cancelledAt ? "cancelled" : c.effectiveAt > now ? `pending until ${formatEt(c.effectiveAt)}` : "in effect";

  return (
    <div className="flex flex-col gap-6">
      {!resolved.ok && (
        <p role="alert" className="rounded-2xl bg-loss/12 px-4 py-3 text-sm">
          The stored limits aren&apos;t valid, so the checklist blocks every entry: {resolved.problems.join("; ")}.
        </p>
      )}
      <p className="text-sm text-muted-foreground">
        {ceilings
          ? <>Hard ceilings from .env: {formatLimit("maxOrderCents", ceilings.maxOrderCents)} per order and {formatLimit("maxOrderCents", ceilings.maxDailyOrderCents)} a day. Nothing here can go above them; changing them means editing .env and restarting.</>
          : <>.env sets no hard ceilings (DAWN_MAX_ORDER_USD, DAWN_MAX_DAILY_ORDER_USD), so the checklist blocks every real order; the dry run uses the suggested $100 and $300.</>}
      </p>
      <LimitsForm rows={rows} pinSet={pin.set} pinLocked={pin.set && pin.lockedUntil ? `Locked after too many wrong PINs, until ${formatEt(pin.lockedUntil)}.` : null} />
      <div className="flex flex-col gap-2">
        <h3 className="text-sm font-medium">Recent changes</h3>
        {recent.length === 0 ? (
          <p className="text-sm text-muted-foreground">No changes yet: every limit is at its default.</p>
        ) : (
          <ul className="flex flex-col gap-1 text-sm">
            {recent.map((c) => (
              <li key={c.id} className="flex flex-wrap gap-x-2">
                <span className="text-muted-foreground">{etWhen(c.requestedAt, now)}</span>
                <span>
                  {isLimitKey(c.key)
                    ? `${LIMIT_META[c.key].label}: ${formatLimit(c.key, c.oldValue)} → ${formatLimit(c.key, c.newValue)}`
                    : `${c.key}: ${c.oldValue} → ${c.newValue}`}
                </span>
                <span className="text-muted-foreground">({c.riskier ? "riskier" : "safer"}, {statusOf(c)})</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
