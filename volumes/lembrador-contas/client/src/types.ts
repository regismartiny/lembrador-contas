export type PaymentType = 'PIX' | 'DINHEIRO';
export type ActiveBillStatus = 'UNPAID' | 'PAID' | 'ERROR';
export type ValueSourceType = 'TABLE' | 'EMAIL' | 'API';
export type BillType = 'RECURRENT_SERVICE' | 'PURCHASE';
export type EntityStatus = 'ACTIVE' | 'INACTIVE';

export interface SessionUser {
  _id: string;
  name: string;
  email: string;
  admin: boolean;
  status: EntityStatus;
}

export interface SessionInfo {
  authRequired: boolean;
  authDisabled: boolean;
  authenticated: boolean;
  user: SessionUser | null;
  isAdmin: boolean;
  actorName: string;
  csrfToken?: string;
  vapidPublicKey?: string | null;
}

export interface ResidentUser {
  _id: string;
  name: string;
  email: string;
  admin: boolean;
  status: EntityStatus;
  hasAssignedBills?: boolean;
}

export interface ActiveBillItem {
  _id: string;
  billId: string | null;
  name: string;
  company: string;
  users: string[];
  dueDate: string | null;
  value: number | null;
  prevValue: number | null;
  icon: string;
  status: ActiveBillStatus;
  paymentType: PaymentType;
  referencePeriod: string;
  valueSourceType: ValueSourceType | string;
  attachmentFilename: string;
  hasPdf: boolean;
  pdfUrl: string | null;
  pixCode: string;
  barcode: string;
  notes: string;
  paidAt: string | null;
  paidBy: string;
  created_at?: string | null;
  updated_at?: string | null;
}

export interface ConfiguredBill {
  _id: string;
  name: string;
  company: string;
  type: BillType;
  valueSourceType: ValueSourceType;
  valueSourceId: string;
  dueDay: number;
  icon: string;
  pixKey: string;
  category: string;
  paymentType: PaymentType;
  status: EntityStatus;
  users: string[];
}

export interface TableEntry {
  period: { month: number; year: number };
  value: number;
}

export interface TableSource {
  _id: string;
  name: string;
  status: EntityStatus;
  data: TableEntry[];
}

export interface EmailSource {
  _id: string;
  address: string;
  subject: string;
  dataParser: string;
  cpf?: string;
  matricula?: string;
  status: EntityStatus;
}

export interface ApiSource {
  _id: string;
  name: string;
  url: string;
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  body?: string;
  value: string;
  status: EntityStatus;
}

export interface AvailablePdfFile {
  filename: string;
  sizeBytes: number;
  updatedAt: string;
}

export interface CorsanOAuthStatus {
  connected: boolean;
  expiresAt: number | null;
  updatedAt: string | null;
  configReady?: boolean;
  configured?: {
    clientId: boolean;
    apiScope: boolean;
    apimSubscriptionKey: boolean;
    tenantId: boolean;
  };
}

export interface BootstrapPayload {
  session: SessionInfo;
  activeBills: ActiveBillItem[];
  closedPeriods?: string[];
  users: ResidentUser[];
  bills: ConfiguredBill[];
  sources: {
    tables: TableSource[];
    emails: EmailSource[];
    apis: ApiSource[];
    availablePdfs: AvailablePdfFile[];
    corsanOAuth?: CorsanOAuthStatus;
  };
  enums: Record<string, Record<string, string>>;
  lastUpdate: string | null;
}

export interface SyncProgressEvent {
  stage: 'started' | 'source_done' | 'bill_saved' | 'completed' | 'error';
  billCount?: number;
  counts?: { table: number; email: number; api: number };
  source?: 'TABLE' | 'EMAIL' | 'API';
  count?: number;
  name?: string;
  referencePeriod?: string;
  value?: number;
  hasPdf?: boolean;
  processedCount?: number;
  skippedClosedCount?: number;
  skippedClosedPeriods?: string[];
  message?: string;
}

export type ReportMode = 'simplified' | 'detailed';

export interface ReportSummaryResponse {
  report: {
    filters: {
      userId: string;
      userName: string;
      startPeriod: string;
      endPeriod: string;
      startLabel: string | null;
      endLabel: string | null;
      mode: ReportMode;
      modeLabel: string;
    };
    summary: {
      totalBills: number;
      monthsCount: number;
      totalValue: number;
      paidValue: number;
      paidCount: number;
      unpaidValue: number;
      unpaidCount: number;
      errorCount: number;
      byPaymentType: Array<{ type: string; label: string; total: number; count: number }>;
    };
    userBreakdown: Array<{
      userId: string;
      userName: string;
      billCount: number;
      sharedBillCount: number;
      totalShare: number;
      paidShare: number;
      unpaidShare: number;
      byPaymentType: Array<{ type: string; label: string; total: number; count: number }>;
    }>;
    months: Array<{
      month: string;
      formattedMonth: string;
      billCount: number;
      totalValue: number;
      paidValue: number;
      unpaidValue: number;
      paymentTypeSummaries: Array<{ type: string; label: string; total: number; count: number }>;
      bills: Array<{
        _id: string;
        name: string;
        formattedDueDate: string;
        paymentType: string;
        paymentTypeLabel: string;
        status: ActiveBillStatus;
        statusLabel: string;
        userNames: string[];
        userCount: number;
        isShared: boolean;
        fullValue: number | null;
        effectiveValue: number | null;
      }>;
    }>;
  };
  generatedAt: string;
  exportCsvUrl: string;
}

export type NotificationGrouping = 'INDIVIDUAL' | 'DAILY_GROUPED';
export type NotificationBillScope = 'MINE' | 'ALL';
export type NotificationDigestFrequency = 'DAILY' | 'WEEKLY';

export interface NotificationPreferences {
  enabled: boolean;
  mutedUntil: string | null;
  triggers: {
    upcomingDue: {
      enabled: boolean;
      daysBefore: number[];
    };
    dueToday: {
      enabled: boolean;
    };
    overdue: {
      enabled: boolean;
      repeatEveryDays: number;
      maxRepeats: number;
    };
    billSynced: {
      enabled: boolean;
    };
    sharedBillPaid: {
      enabled: boolean;
    };
    periodClosed: {
      enabled: boolean;
    };
    syncFailed: {
      enabled: boolean;
    };
    digest: {
      enabled: boolean;
      frequency: NotificationDigestFrequency;
      weeklyDay: number;
    };
  };
  schedule: {
    preferredTimes: string[];
    quietHours: {
      enabled: boolean;
      start: string;
      end: string;
    };
    allowedWeekdays: number[];
    allowCriticalOnMutedDays: boolean;
    grouping: NotificationGrouping;
  };
  filters: {
    billScope: NotificationBillScope;
    paymentTypes: PaymentType[];
    minValue: number | null;
    mutedBillIds: string[];
  };
}

export interface NotificationDevice {
  _id: string;
  deviceLabel: string;
  userId: string | null;
  userEmail: string;
  enabled: boolean;
  isCurrentDevice: boolean;
  endpointHint: string;
  lastUsedAt: string | null;
  createdAt: string | null;
}

export interface NotificationHistoryItem {
  _id: string;
  title: string;
  body: string;
  reason: string;
  reasonLabel: string;
  deliveryStatus: string;
  deliveredCount: number;
  dueDate: string | null;
  daysBeforeDue: number | null;
  activeBillId: string | null;
  notifiedAt: string | null;
}

export interface NotificationPreviewItem {
  billId: string;
  billName: string;
  dueDate: string;
  daysUntilDue: number;
  value: number | null;
  reason: string;
}

export interface NotificationPreview {
  muted: boolean;
  mutedUntil: string | null;
  nextSlot: string | null;
  eligibleCount: number;
  items: NotificationPreviewItem[];
}

export interface NotificationSettingsResponse {
  preferences: NotificationPreferences;
  globalPreferences: NotificationPreferences | null;
  devices: NotificationDevice[];
  history: NotificationHistoryItem[];
  preview: NotificationPreview;
  vapidConfigured: boolean;
  vapidPublicKey: string | null;
  scopeKey: string;
  canEditGlobal: boolean;
}
