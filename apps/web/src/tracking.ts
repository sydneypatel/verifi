import { getDeviceId } from './storage';

// Where this device came from, for Experiment 2: the ?ref= tag on the link (e.g. getverifi.vercel.app/?ref=c2-07-a)
// and the site the click came from (t.co for X, reddit.com), when the browser says.
// The first tag and site a device arrives with are kept on the device and sent with every check,
// so a check made days later still counts toward the reply that brought the person in.
// Nothing here identifies a person: the device id is a random value from storage.ts.

const BASE = import.meta.env.VITE_API_URL ?? '';
const KEY = 'verifi.arrival.v1';

interface Arrival {
  ref: string | null;
  referrer: string | null;
  at: string;
}

const cleanRef = (value: string | null) => {
  const ref = value?.trim().toLowerCase() ?? '';
  return /^[a-z0-9][a-z0-9._-]{0,47}$/.test(ref) ? ref : null;
};

function referrerHost(): string | null {
  try {
    if (!document.referrer) return null;
    const host = new URL(document.referrer).hostname.replace(/^www\./, '').toLowerCase();
    return host && host !== location.hostname.replace(/^www\./, '') ? host : null;
  } catch {
    return null;
  }
}

function readArrival(): Arrival | null {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as Arrival) : null;
  } catch {
    return null;
  }
}

let arrival: Arrival | null = null;

/** The ?ref= tag and referring site this device first arrived with. */
export function getArrival(): { ref: string | null; referrer: string | null } {
  return { ref: arrival?.ref ?? null, referrer: arrival?.referrer ?? null };
}

/** Headers that tie a request to the link this device came from. */
export function arrivalHeaders(): Record<string, string> {
  const { ref, referrer } = getArrival();
  return { ...(ref ? { 'x-verifi-ref': ref } : {}), ...(referrer ? { 'x-verifi-referrer': referrer } : {}) };
}

/** Run once when the app opens: note where this visit came from and log it. */
export function recordVisit(): void {
  const params = new URLSearchParams(location.search);
  const ref = cleanRef(params.get('ref'));
  const referrer = referrerHost();

  // First touch wins: a device keeps the first tag and site it arrived with.
  const saved = readArrival();
  arrival = saved ?? (ref || referrer ? { ref, referrer, at: new Date().toISOString() } : null);
  if (saved && !saved.ref && ref) arrival = { ...saved, ref };
  if (arrival && arrival !== saved) {
    try {
      localStorage.setItem(KEY, JSON.stringify(arrival));
    } catch {
      // No storage: the tag still goes with this visit, just not with later ones.
    }
  }

  // Tidy the address bar so a shared or saved link doesn't carry someone else's tag.
  if (params.has('ref')) {
    params.delete('ref');
    const query = params.toString();
    history.replaceState(history.state, '', `${location.pathname}${query ? `?${query}` : ''}${location.hash}`);
  }

  // This visit's own tag and site, falling back to the saved ones.
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-verifi-device': getDeviceId() };
  const visitRef = ref ?? arrival?.ref ?? null;
  const visitReferrer = referrer ?? arrival?.referrer ?? null;
  if (visitRef) headers['x-verifi-ref'] = visitRef;
  if (visitReferrer) headers['x-verifi-referrer'] = visitReferrer;
  fetch(`${BASE}/api/check`, { method: 'POST', headers, body: JSON.stringify({ event: 'visit' }), keepalive: true }).catch(() => {
    // Counting visits never gets in the way of using the app.
  });
}
