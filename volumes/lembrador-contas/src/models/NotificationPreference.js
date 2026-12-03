import mongoose from 'mongoose'

const notificationPreferenceSchema = new mongoose.Schema({
    scopeKey: { type: String, unique: true, required: true }, // 'GLOBAL' or 'user:<objectId>'
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'usercollection', default: null },
    enabled: { type: Boolean, default: true },
    mutedUntil: { type: Date, default: null },
    triggers: {
        upcomingDue: {
            enabled: { type: Boolean, default: true },
            daysBefore: { type: [Number], default: [7, 3, 1] },
        },
        dueToday: {
            enabled: { type: Boolean, default: true },
        },
        overdue: {
            enabled: { type: Boolean, default: true },
            repeatEveryDays: { type: Number, default: 1 },
            maxRepeats: { type: Number, default: 5 },
        },
        billSynced: {
            enabled: { type: Boolean, default: true },
        },
        sharedBillPaid: {
            enabled: { type: Boolean, default: true },
        },
        periodClosed: {
            enabled: { type: Boolean, default: true },
        },
        syncFailed: {
            enabled: { type: Boolean, default: true },
        },
        digest: {
            enabled: { type: Boolean, default: false },
            frequency: { type: String, enum: ['DAILY', 'WEEKLY'], default: 'WEEKLY' },
            weeklyDay: { type: Number, default: 1 }, // 0=Dom .. 6=Sáb
        },
    },
    schedule: {
        preferredTimes: { type: [String], default: ['09:00'] },
        quietHours: {
            enabled: { type: Boolean, default: true },
            start: { type: String, default: '22:00' },
            end: { type: String, default: '08:00' },
        },
        allowedWeekdays: { type: [Number], default: [0, 1, 2, 3, 4, 5, 6] },
        allowCriticalOnMutedDays: { type: Boolean, default: true },
        grouping: { type: String, enum: ['INDIVIDUAL', 'DAILY_GROUPED'], default: 'INDIVIDUAL' },
    },
    filters: {
        billScope: { type: String, enum: ['MINE', 'ALL'], default: 'MINE' },
        paymentTypes: { type: [String], default: ['PIX', 'DINHEIRO'] },
        minValue: { type: Number, default: null },
        mutedBillIds: { type: [String], default: [] },
    },
    created_at: { type: Date, default: Date.now },
    updated_at: { type: Date, default: Date.now },
}, { collection: 'notificationpreferencecollection' })

notificationPreferenceSchema.pre('save', function (next) {
    const currentDate = new Date()
    this.updated_at = currentDate
    if (!this.created_at) {
        this.created_at = currentDate
    }
    next()
})

notificationPreferenceSchema.index({ scopeKey: 1 }, { unique: true })
notificationPreferenceSchema.index({ userId: 1 })

const NotificationPreference = mongoose.model(
    'notificationpreferencecollection',
    notificationPreferenceSchema,
    'notificationpreferencecollection'
)

export { NotificationPreference }
