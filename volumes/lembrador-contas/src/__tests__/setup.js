import { mock } from 'bun:test';

// Required by app.js at import time — prevents process.exit(1)
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-for-testing';

// Ensure APP_PASSWORD is unset for tests so requireAuth calls next() immediately
delete process.env.APP_PASSWORD;

// Mock CSRF middleware to allow POST requests in tests
mock.module('../middleware/csrf.js', () => ({
    generateToken: (_req, _res) => 'test-csrf-token',
    doubleCsrfProtection: (req, res, next) => next(),
    doubleCsrfProtectionWithSkip: (req, res, next) => next(),
}));

// Mock auth middleware to always allow access
mock.module('../middleware/auth.js', () => ({
    requireAuth: (req, res, next) => next(),
    requireAdmin: (req, res, next) => next(),
    cloudflareAuth: (req, res, next) => next(),
}));

// Mock Gmail client to prevent OAuth calls at import time
mock.module('../util/gmail.js', () => ({
    default: {
        listUnreadMessages: (cb) => cb([]),
        getMessage: (id, fields, cb) => cb(null),
        findMessages: () => Promise.resolve([]),
        getAttachments: () => Promise.resolve(null),
    }
}));

// Mock web-push to prevent external API calls
mock.module('web-push', () => ({
    default: {
        sendNotification: () => Promise.resolve(),
        setVapidDetails: () => {},
        generateVAPIDKeys: () => ({ publicKey: 'test', privateKey: 'test' }),
    }
}));

// Returns a Promise that also has a .lean() method (mirrors Mongoose query API).
// This lets both `await Model.find()` and `await Model.find().lean()` work.
function makeQuery(result) {
    const p = Promise.resolve(result);
    p.lean = () => Promise.resolve(result);
    return p;
}

// Configurable mock data — route tests can import and modify before running
export const mockData = {
    activeBills: [],
    users: [],
    bills: [],
    tables: [],
    emails: [],
    apis: [],
    pushSubscriptions: [],
    reminders: [],
    notificationPreferences: [],
};

export function resetMockData() {
    mockData.activeBills.length = 0;
    mockData.users.length = 0;
    mockData.bills.length = 0;
    mockData.tables.length = 0;
    mockData.emails.length = 0;
    mockData.apis.length = 0;
    mockData.pushSubscriptions.length = 0;
    mockData.reminders.length = 0;
    mockData.notificationPreferences.length = 0;
}

// Prevent db.js from connecting to MongoDB during tests
mock.module('../db.js', () => {
    function makeMockCollection(key, extra = {}) {
        return {
            ...extra,
            deleteMany: async () => {
                const arr = mockData[key];
                const deletedCount = arr.length;
                arr.length = 0;
                return { deletedCount };
            },
            insertMany: async (docs) => {
                const arr = mockData[key];
                const cloned = docs.map(d => ({ ...d }));
                arr.push(...cloned);
                return { insertedCount: cloned.length };
            },
            bulkWrite: async (ops) => {
                const arr = mockData[key];
                for (const op of ops) {
                    if (op.replaceOne) {
                        const targetId = op.replaceOne.filter?._id?.toString?.();
                        const idx = arr.findIndex(item => item._id?.toString?.() === targetId);
                        if (idx >= 0) {
                            arr[idx] = { ...op.replaceOne.replacement };
                        } else if (op.replaceOne.upsert) {
                            arr.push({ ...op.replaceOne.replacement });
                        }
                    } else if (op.insertOne) {
                        arr.push({ ...op.insertOne.document });
                    }
                }
                return { ok: 1 };
            },
        };
    }

    class MockActiveBill {
        constructor(data) { Object.assign(this, data); }
        save() { return Promise.resolve(this); }
        static find()                   { return makeQuery(mockData.activeBills); }
        static findById(id)             { const bill = mockData.activeBills.find(x => x._id === id || x._id?.toString?.() === id.toString?.()); return makeQuery(bill || null); }
        static distinct(field)          { return Promise.resolve(Array.from(new Set(mockData.activeBills.map(b => b[field]).filter(Boolean)))); }
        static findOneAndUpdate(query, update) {
            const existing = mockData.activeBills.find(x =>
                (query?._id && x._id?.toString?.() === query._id.toString?.()) ||
                (query?.name && x.name === query.name &&
                    (!query.referencePeriod || x.referencePeriod === query.referencePeriod) &&
                    (!query.dueDate || x.dueDate?.getTime?.() === query.dueDate?.getTime?.()))
            );
            const setFields = update?.$set || (update?.$setOnInsert ? {} : update || {});
            const insertFields = !existing ? (update?.$setOnInsert || {}) : {};
            const next = { ...(existing || {}), ...insertFields, ...setFields, _id: existing?._id || query?._id || 'mock-active-bill-id' };
            if (existing) Object.assign(existing, next);
            else mockData.activeBills.push(next);
            return makeQuery(next);
        }
        static findOneAndDelete(query) {
            const idx = mockData.activeBills.findIndex(x => x._id?.toString?.() === query?._id?.toString?.());
            if (idx >= 0) {
                const [deleted] = mockData.activeBills.splice(idx, 1);
                return makeQuery(deleted || null);
            }
            return makeQuery(null);
        }
        static deleteMany(query) {
            if (query?._id?.$in && Array.isArray(query._id.$in)) {
                const idSet = new Set(query._id.$in.map(id => String(id)));
                let deletedCount = 0;
                for (let i = mockData.activeBills.length - 1; i >= 0; i--) {
                    if (idSet.has(String(mockData.activeBills[i]._id))) {
                        mockData.activeBills.splice(i, 1);
                        deletedCount++;
                    }
                }
                return makeQuery({ deletedCount });
            }
            return makeQuery({ deletedCount: 0 });
        }
        static collection = makeMockCollection('activeBills', {
            createIndex: () => Promise.resolve(),
            dropIndex: () => Promise.resolve(),
        });
    }

    class MockBill {
        constructor(data) { Object.assign(this, data); }
        save() { mockData.bills.push(this); return Promise.resolve(this); }
        static find()                   { return makeQuery(mockData.bills); }
        static findById(id)             { const b = mockData.bills.find(x => x._id === id || x._id?.toString?.() === id?.toString?.()); return makeQuery(b || null); }
        static findOneAndUpdate(query, update) {
            const existing = mockData.bills.find(x => x._id === query?._id || x._id?.toString?.() === query?._id?.toString?.());
            if (existing && update?.$set) Object.assign(existing, update.$set);
            return makeQuery(existing || null);
        }
        static findOneAndDelete()       { return makeQuery(null); }
        static collection = makeMockCollection('bills');
    }

    class MockUser {
        constructor(data) { Object.assign(this, data); }
        save() { return Promise.resolve(this); }
        static find()                   { return makeQuery(mockData.users); }
        static findById()               { return makeQuery(null); }
        static findOne(query) {
            // Return test users for auth-integration tests
            const testUsers = [
                { _id: '1', email: 'admin@example.com', name: 'Admin User', admin: true },
                { _id: '2', email: 'user@example.com', name: 'Regular User', admin: false },
                { _id: '3', email: 'nonadmin@example.com', name: 'Non-admin User', admin: false }
            ];
            const user = testUsers.find(u => u.email === query?.email);
            return makeQuery(user);
        }
        static findOneAndUpdate()       { return makeQuery(null); }
        static findOneAndDelete()       { return makeQuery(null); }
        static collection = makeMockCollection('users');
    }

    class MockTable {
        constructor(data) { Object.assign(this, data); }
        save() { mockData.tables.push(this); return Promise.resolve(this); }
        static find()                   { return makeQuery(mockData.tables); }
        static findById(id)             { const t = mockData.tables.find(x => x._id === id || x.name === id); return makeQuery(t || null); }
        static findOneAndUpdate()       { return makeQuery(null); }
        static findOneAndDelete()       { return makeQuery(null); }
        static collection = makeMockCollection('tables');
    }

    class MockEmail {
        constructor(data) { Object.assign(this, data); }
        save() { return Promise.resolve(this); }
        static find()                   { return makeQuery(mockData.emails); }
        static findById(id)             { const e = mockData.emails.find(x => x._id === id || x._id?.toString?.() === id?.toString?.()); return makeQuery(e || null); }
        static findOneAndUpdate()       { return makeQuery(null); }
        static findOneAndDelete()       { return makeQuery(null); }
        static collection = makeMockCollection('emails');
    }

    class MockAPI {
        constructor(data) { Object.assign(this, data); }
        save() { return Promise.resolve(this); }
        static find()                   { return makeQuery(mockData.apis); }
        static findById(id)             { const a = mockData.apis.find(x => x._id === id || x._id?.toString?.() === id?.toString?.()); return makeQuery(a || null); }
        static findOneAndUpdate()       { return makeQuery(null); }
        static findOneAndDelete()       { return makeQuery(null); }
        static collection = makeMockCollection('apis');
    }

    // Supports chaining: .deleteMany().lean().exec()
    const execChain = { exec: () => Promise.resolve() };
    const leanChain = { lean: () => execChain };
    class MockPushNotificationSubscription {
        constructor(data) { Object.assign(this, data); }
        save() {
            if (!this._id) this._id = `mock-sub-${mockData.pushSubscriptions.length + 1}`;
            const idx = mockData.pushSubscriptions.findIndex(x => x._id === this._id || x.endpoint === this.endpoint);
            if (idx >= 0) mockData.pushSubscriptions[idx] = this;
            else mockData.pushSubscriptions.push(this);
            return Promise.resolve(this);
        }
        static find(query) {
            if (!query || Object.keys(query).length === 0) return makeQuery(mockData.pushSubscriptions);
            const filtered = mockData.pushSubscriptions.filter(x => {
                if (query.endpoint && x.endpoint !== query.endpoint) return false;
                if (query.userId && String(x.userId) !== String(query.userId)) return false;
                return true;
            });
            return makeQuery(filtered);
        }
        static findById(id) {
            const s = mockData.pushSubscriptions.find(x => String(x._id) === String(id));
            return makeQuery(s || null);
        }
        static findOne(query)          { const s = mockData.pushSubscriptions.find(x => x.endpoint === query?.endpoint || (query?._id && String(x._id) === String(query._id))); return makeQuery(s || null); }
        static findOneAndUpdate(query, update) {
            const existing = mockData.pushSubscriptions.find(x =>
                (query?._id && String(x._id) === String(query._id)) ||
                (query?.endpoint && x.endpoint === query.endpoint)
            );
            const setFields = update?.$set || update || {};
            if (existing) {
                Object.assign(existing, setFields);
                return makeQuery(existing);
            }
            return makeQuery(null);
        }
        static findOneAndDelete(query) {
            const idx = mockData.pushSubscriptions.findIndex(x => String(x._id) === String(query?._id));
            if (idx >= 0) {
                const [deleted] = mockData.pushSubscriptions.splice(idx, 1);
                return makeQuery(deleted);
            }
            return makeQuery(null);
        }
        static deleteMany()            { return leanChain; }
        static deleteOne({ _id })      { const idx = mockData.pushSubscriptions.findIndex(x => x._id == _id); if (idx !== -1) mockData.pushSubscriptions.splice(idx, 1); return Promise.resolve({ deletedCount: 1 }); }
        static create()                { return Promise.resolve({}); }
        static collection = makeMockCollection('pushSubscriptions');
    }

    class MockBillReminder {
        constructor(data) { Object.assign(this, data); }
        save() { mockData.reminders.push(this); return Promise.resolve(this); }
        static find()                  { return makeQuery(mockData.reminders); }
        static findById()              { return makeQuery(null); }
        static findOneAndUpdate()      { return makeQuery(null); }
        static deleteMany(query) {
            if (!query || Object.keys(query).length === 0) {
                const count = mockData.reminders.length;
                mockData.reminders.length = 0;
                return makeQuery({ deletedCount: count });
            }
            if (query.userId) {
                let count = 0;
                for (let i = mockData.reminders.length - 1; i >= 0; i--) {
                    if (String(mockData.reminders[i].userId) === String(query.userId)) {
                        mockData.reminders.splice(i, 1);
                        count++;
                    }
                }
                return makeQuery({ deletedCount: count });
            }
            return leanChain;
        }
        static collection = makeMockCollection('reminders');
    }

    class MockNotificationPreference {
        constructor(data) { Object.assign(this, data); }
        save() {
            if (!this._id) this._id = `mock-pref-${mockData.notificationPreferences.length + 1}`;
            const idx = mockData.notificationPreferences.findIndex(x => x.scopeKey === this.scopeKey);
            if (idx >= 0) mockData.notificationPreferences[idx] = this;
            else mockData.notificationPreferences.push(this);
            return Promise.resolve(this);
        }
        static find() { return makeQuery(mockData.notificationPreferences); }
        static findOne(query) {
            const p = mockData.notificationPreferences.find(x =>
                (query?.scopeKey && x.scopeKey === query.scopeKey) ||
                (query?.userId && String(x.userId) === String(query.userId))
            );
            return makeQuery(p || null);
        }
        static findOneAndUpdate(query, update, options) {
            const existing = mockData.notificationPreferences.find(x => x.scopeKey === query?.scopeKey);
            const setFields = update?.$set || update || {};
            if (existing) {
                Object.assign(existing, setFields);
                return makeQuery(existing);
            }
            if (options?.upsert) {
                const created = {
                    _id: `mock-pref-${mockData.notificationPreferences.length + 1}`,
                    ...(update?.$setOnInsert || {}),
                    ...setFields,
                    scopeKey: query?.scopeKey || setFields.scopeKey,
                };
                mockData.notificationPreferences.push(created);
                return makeQuery(created);
            }
            return makeQuery(null);
        }
        static collection = makeMockCollection('notificationPreferences');
    }

    // Return the default export object that db.js provides
    return {
        connectDB: () => Promise.resolve(),
        default: {
            Mongoose: { connection: { readyState: 1 } },
            connectDB: () => Promise.resolve(),
            User: MockUser,
            Bill: MockBill,
            ActiveBill: MockActiveBill,
            Email: MockEmail,
            Table: MockTable,
            API: MockAPI,
            BillReminder: MockBillReminder,
            PushNotificationSubscription: MockPushNotificationSubscription,
            NotificationPreference: MockNotificationPreference,
            PeriodFilterEnum: {
                ALL: 'Todos',
                CURRENT_AND_FUTURE: 'Mês atual e futuros',
                LAST_3_MONTHS: 'Últimos 3 meses',
                LAST_6_MONTHS: 'Últimos 6 meses',
                CURRENT_YEAR: 'Este ano',
            },
            StatusEnum: { ACTIVE: 'ACTIVE', INACTIVE: 'INACTIVE' },
            HttpMethodEnum: { GET: 'GET', POST: 'POST', PUT: 'PUT', DELETE: 'DELETE' },
            ValueSourceTypeEnum: { TABLE: 'TABLE', EMAIL: 'EMAIL', API: 'API' },
            BillTypeEnum: { RECURRENT_SERVICE: 'RECURRENT_SERVICE', PURCHASE: 'PURCHASE' },
            PaymentTypeEnum: { PIX: 'PIX', BOLETO: 'BOLETO' },
            ActiveBillStatusEnum: { PENDING: 'PENDING', PAID: 'PAID' },
            DataTypeEnum: { BODY: 'Corpo do email', PDF_ATTACHMENT: 'Anexo PDF' },
            DataParserEnum: { CPFL_EMAIL: 'cpflEmailParser', CORSAN_EMAIL: 'corsanEmailParser' },
            ReminderStatusEnum: { CREATED: 'Criado', PAYD: 'Pago', CANCELED: 'Cancelado' },
        }
    };
});

// Mock logger to prevent console output during tests
mock.module('../util/logger.js', () => {
    const formatLogMessage = (message, ...args) => {
        if (args.length === 0) return message;
        const formattedArgs = args.map(arg => {
            if (arg instanceof Error) return arg.message;
            if (typeof arg === 'string') return arg;
            if (arg === undefined || arg === null) return String(arg);
            return JSON.stringify(arg);
        });
        return `${message} ${formattedArgs.join(' ')}`;
    };

    return {
        default: { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} },
        formatLogMessage,
    };
});
