// Declarations only — no runtime values. Every consumer imports these with
// `import type`, so nothing is emitted at runtime. If a runtime export (enum,
// const, function) is ever needed, rename this back to SharedTypes.ts.
export interface Chore {
  id: number;
  name: string;
  roomId: number;
  dateLastCompleted: Date;
  duration: number;
  frequency: number;
  urgency?: 'low' | 'medium' | 'high';
}

export type SwipeStyle = 'ios' | 'android';

export interface Room {
  id: number;
  householdId: number;
  name: string;
}

export interface ApiResponse<T> {
  success: boolean;
  data?: T;
  error?: string;
  warning?: string;
}

export interface AdminUserHousehold {
  id: number;
  name: string;
}

export interface AdminUser {
  id: number;
  email: string;
  timezone: string | null;
  isAdmin: boolean;
  households: AdminUserHousehold[];
}

export interface HouseholdListItem {
  id: number;
  name: string;
}

export interface Household {
  id: number;
  name: string;
  timezone: string;
}

// Wire shape returned by GET/POST /api/notifications/*. `server`/`topic`/
// `subscriberToken` are present only when provisioned — the UI uses them to
// build the ntfy subscribe link/QR and to display the token for manual entry.
// `username` (the person's ntfy account) and `setupUrl` (the shared setup-page
// link with app/user/name filled in) are likewise present only when provisioned.
export interface NotificationStatus {
  provisioned: boolean;
  enabled: boolean;
  server?: string;
  topic?: string;
  subscriberToken?: string;
  username?: string;
  setupUrl?: string;
}

// POST /api/notifications/enable response: the status, plus the generated ntfy
// password on a first-time enable only. Shown to the person once; never stored.
export type EnableNotificationsResult = NotificationStatus & { password?: string };

// POST /api/notifications/reset-password response: a freshly generated ntfy password.
export type NewNotificationPassword = { password: string };

// GET /api/notifications/households item, and the
// PUT /api/notifications/households/:householdId response.
export interface HouseholdNotificationOptIn {
  householdId: number;
  householdName: string;
  optedIn: boolean;
}

export interface JoinRequest {
  id: number;
  householdId: number;
  householdName: string;
  requestedEmail: string;
  requestedByEmail: string;
  status: 'pending' | 'approved' | 'denied';
  createdAt: string;
}
