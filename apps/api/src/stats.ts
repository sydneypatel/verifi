import type { ActivityRow } from './store';

// Experiment 2 counts, computed from the production check and visit logs.
//
//   GET /api/check?stats=exp2&since=2026-11-20            counts since that day (New York time)
//   ...&exclude=<device id>,<device id>                     also leave out these devices
//
// Left out automatically: devices that were already checking before `since` (the team's own phones),
// devices that opened a ?ref=team link, Exp 3 participants (?ref=c3-...), and test devices tagged
// "exp1-..." or "test-...".
// Nothing returned identifies a person or a post: counts only.

const DAY_MS = 24 * 60 * 60 * 1000;
const RETURN_WINDOW_MS = 7 * DAY_MS;
// A second check sooner than this is the same sitting, not a return.
const RETURN_GAP_MS = 60 * 60 * 1000;

const nyDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
const dayOf = (iso: string) => nyDate.format(new Date(iso));

/** Midnight New York time at the start of a YYYY-MM-DD day, as an ISO timestamp. */
export function nyMidnight(day: string): string {
  // Try both offsets New York uses and keep the one that lands on that calendar day at 00:00.
  for (const offset of ['-05:00', '-04:00']) {
    const iso = new Date(`${day}T00:00:00${offset}`).toISOString();
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', hourCycle: 'h23' }).format(new Date(iso));
    if (dayOf(iso) === day && parts.startsWith('00')) return iso;
  }
  return new Date(`${day}T05:00:00Z`).toISOString();
}

const TEST_DEVICE = /^(exp1-|test-)/i;
const variantOf = (ref: string | null) => ref?.match(/^c2-.*-([ab])$/i)?.[1]?.toUpperCase() ?? null;
const rate = (part: number, whole: number) => (whole === 0 ? null : Math.round((part / whole) * 1000) / 10);

interface Bucket {
  visitDevices: Set<string>;
  checkingDevices: Set<string>;
}
const bucket = (): Bucket => ({ visitDevices: new Set(), checkingDevices: new Set() });

export interface Exp2Stats {
  window: { since: string; until: string; timeZone: 'America/New_York' };
  excluded: { teamDevices: number; taggedDevices: number; listedDevices: number; checksLeftOut: number };
  totals: {
    checks: number;
    freshChecks: number;
    postsChecked: number;
    checkingDevices: number;
    visitDevices: number;
    visitDevicesThatChecked: number;
    checksWithoutDevice: number;
  };
  ownCheckRate: { percent: number | null; note: string };
  returns: { eligibleDevices: number; returnedWithNewPost: number; percent: number | null; allDevicesReturned: number; note: string };
  byDay: { date: string; checks: number; checkingDevices: number; newCheckingDevices: number; visitDevices: number }[];
  byVariant: { variant: string; visitDevices: number; checkingDevices: number; ownCheckPercent: number | null }[];
  byRef: { ref: string; visitDevices: number; checkingDevices: number }[];
  byReferrer: { referrer: string; visitDevices: number; checkingDevices: number }[];
}

export function exp2Stats(
  data: { checks: ActivityRow[]; visits: ActivityRow[]; firstSeen: Record<string, string> },
  options: { since: string; until?: Date; exclude?: string[] },
): Exp2Stats {
  const until = options.until ?? new Date();
  const listed = new Set((options.exclude ?? []).filter(Boolean));
  const team = new Set(Object.keys(data.firstSeen));
  const tagged = new Set<string>();
  for (const row of [...data.visits, ...data.checks]) {
    if (!row.device) continue;
    // Team phones (?ref=team), test runs, and Exp 3 participants (?ref=c3-...) aren't Exp 2 readers.
    if (TEST_DEVICE.test(row.device) || row.ref === 'team' || row.ref?.startsWith('c3-')) tagged.add(row.device);
  }
  const excluded = (device: string | null) => !!device && (team.has(device) || tagged.has(device) || listed.has(device));

  const checks = data.checks.filter((c) => !excluded(c.device));
  const visits = data.visits.filter((v) => !excluded(v.device));

  // First ref and referrer each device arrived with (first touch), from visits, else from its first check.
  const firstTouch = new Map<string, { ref: string | null; referrer: string | null }>();
  for (const row of [...visits, ...checks].sort((a, b) => a.created_at.localeCompare(b.created_at))) {
    if (row.device && !firstTouch.has(row.device)) firstTouch.set(row.device, { ref: row.ref, referrer: row.referrer });
  }

  const visitDevices = new Set(visits.map((v) => v.device).filter((d): d is string => !!d));
  const checksByDevice = new Map<string, ActivityRow[]>();
  for (const c of checks) {
    if (!c.device) continue;
    const list = checksByDevice.get(c.device) ?? [];
    list.push(c);
    checksByDevice.set(c.device, list);
  }
  const checkingDevices = new Set(checksByDevice.keys());
  const visitThenCheck = [...visitDevices].filter((d) => checkingDevices.has(d)).length;

  // Returned = checked a different post at least an hour after the first check, within 7 days.
  let eligible = 0;
  let returnedEligible = 0;
  let returnedAll = 0;
  for (const list of checksByDevice.values()) {
    const first = list[0]!;
    const start = Date.parse(first.created_at);
    const returned = list.some(
      (c) => c.post_hash !== first.post_hash && Date.parse(c.created_at) - start >= RETURN_GAP_MS && Date.parse(c.created_at) - start <= RETURN_WINDOW_MS,
    );
    if (returned) returnedAll += 1;
    if (until.getTime() - start >= RETURN_WINDOW_MS) {
      eligible += 1;
      if (returned) returnedEligible += 1;
    }
  }

  // By day (New York time).
  const days = new Map<string, { checks: number; devices: Set<string>; fresh: Set<string>; visitors: Set<string> }>();
  const day = (d: string) => {
    if (!days.has(d)) days.set(d, { checks: 0, devices: new Set(), fresh: new Set(), visitors: new Set() });
    return days.get(d)!;
  };
  const seenDevice = new Set<string>();
  for (const c of checks) {
    const d = day(dayOf(c.created_at));
    d.checks += 1;
    if (c.device) {
      d.devices.add(c.device);
      if (!seenDevice.has(c.device)) d.fresh.add(c.device);
      seenDevice.add(c.device);
    }
  }
  for (const v of visits) if (v.device) day(dayOf(v.created_at)).visitors.add(v.device);

  // By first-touch ref, variant and referrer.
  const byRef = new Map<string, Bucket>();
  const byVariant = new Map<string, Bucket>();
  const byReferrer = new Map<string, Bucket>();
  const allDevices = new Set([...visitDevices, ...checkingDevices]);
  for (const device of allDevices) {
    const touch = firstTouch.get(device) ?? { ref: null, referrer: null };
    const keys: [Map<string, Bucket>, string][] = [
      [byRef, touch.ref ?? '(no tag)'],
      [byVariant, variantOf(touch.ref) ?? '(no A/B tag)'],
      [byReferrer, touch.referrer ?? '(not sent)'],
    ];
    for (const [map, key] of keys) {
      const b = map.get(key) ?? bucket();
      if (visitDevices.has(device)) b.visitDevices.add(device);
      if (checkingDevices.has(device)) b.checkingDevices.add(device);
      map.set(key, b);
    }
  }
  const rows = (map: Map<string, Bucket>) =>
    [...map.entries()]
      .map(([k, b]) => ({
        key: k,
        visitDevices: b.visitDevices.size,
        checkingDevices: b.checkingDevices.size,
        visitThenCheck: [...b.visitDevices].filter((d) => b.checkingDevices.has(d)).length,
      }))
      .sort((a, b) => b.checkingDevices - a.checkingDevices || b.visitDevices - a.visitDevices);

  return {
    window: { since: options.since, until: until.toISOString(), timeZone: 'America/New_York' },
    excluded: {
      teamDevices: team.size,
      taggedDevices: tagged.size,
      listedDevices: listed.size,
      checksLeftOut: data.checks.length - checks.length,
    },
    totals: {
      checks: checks.length,
      freshChecks: checks.filter((c) => !c.cached).length,
      postsChecked: new Set(checks.map((c) => c.post_hash)).size,
      checkingDevices: checkingDevices.size,
      visitDevices: visitDevices.size,
      visitDevicesThatChecked: visitThenCheck,
      checksWithoutDevice: checks.filter((c) => !c.device).length,
    },
    ownCheckRate: {
      percent: rate(visitThenCheck, visitDevices.size),
      note: visitDevices.size
        ? 'Devices that opened the app and then ran a check, out of devices that opened it. Visits are only logged from this build on.'
        : 'No visits logged yet. Visits are recorded from this build on; before it, only checks were logged.',
    },
    returns: {
      eligibleDevices: eligible,
      returnedWithNewPost: returnedEligible,
      percent: rate(returnedEligible, eligible),
      allDevicesReturned: returnedAll,
      note: 'Checked a different post at least 1 hour and at most 7 days after its first check. Only devices whose first check is 7+ days old count toward the percent.',
    },
    byDay: [...days.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, d]) => ({ date, checks: d.checks, checkingDevices: d.devices.size, newCheckingDevices: d.fresh.size, visitDevices: d.visitors.size })),
    byVariant: rows(byVariant).map((r) => ({ variant: r.key, visitDevices: r.visitDevices, checkingDevices: r.checkingDevices, ownCheckPercent: rate(r.visitThenCheck, r.visitDevices) })),
    byRef: rows(byRef).map((r) => ({ ref: r.key, visitDevices: r.visitDevices, checkingDevices: r.checkingDevices })),
    byReferrer: rows(byReferrer).map((r) => ({ referrer: r.key, visitDevices: r.visitDevices, checkingDevices: r.checkingDevices })),
  };
}
