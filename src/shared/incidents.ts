export const incidentCategories = ['preparation','stall','decoder','renderer','process','shutdown','manual'] as const;
export type IncidentCategory = typeof incidentCategories[number];
export type Incident = {
  id: number; created_at: number; app_version: string; name: string; details: string; category: IncidentCategory;
  room_name: string | null; user: string | null; associated_user: string | null; issue_id: number | null;
  user_feedback: string; track_details: Record<string, string | number | boolean | null> | null;
  sharing: 'private' | 'pending' | 'sent' | 'unavailable';
};
export type IncidentAction =
  | { operation: 'incidents.list' | 'invalid.list'; page: number }
  | { operation: 'incidents.add'; name: string; details: string }
  | { operation: 'incidents.feedback'; id: number; feedback: string }
  | { operation: 'incidents.issue'; id: number; issueId: number }
  | { operation: 'invalid.add' | 'invalid.restore'; versionId: string };
export const incidentActions = ['incidents.list','incidents.add','incidents.feedback','incidents.issue','invalid.list','invalid.add','invalid.restore'] as const;

export function parseIncidentAction(input: unknown): IncidentAction | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const v = input as Record<string, unknown>;
  const whole = (n: unknown) => Number.isSafeInteger(n) && Number(n) > 0;
  const text = (s: unknown, n: number, allowEmpty = false) => typeof s === 'string' && (allowEmpty || !!s.trim()) &&
    s.length <= n && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(s);
  const keys = Object.keys(v).length;
  switch (v.operation) {
    case 'incidents.list': case 'invalid.list':
      if (keys === 2 && (v.page === 0 || whole(v.page)) && Number(v.page) <= 1_000_000) return input as IncidentAction;
      break;
    case 'incidents.add':
      if (keys === 3 && text(v.name, 120) && text(v.details, 2000)) return input as IncidentAction;
      break;
    case 'incidents.feedback':
      if (keys === 3 && whole(v.id) && text(v.feedback, 2000, true)) return input as IncidentAction;
      break;
    case 'incidents.issue':
      if (keys === 3 && whole(v.id) && whole(v.issueId)) return input as IncidentAction;
      break;
    case 'invalid.add': case 'invalid.restore':
      if (keys === 2 && text(v.versionId, 500)) return input as IncidentAction;
  }
  return null;
}
