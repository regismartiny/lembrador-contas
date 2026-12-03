import mongoose from 'mongoose'
import { ReminderStatusEnum, NotificationReasonEnum, NotificationDeliveryStatusEnum } from '../enums.js'

const billReminderSchema = new mongoose.Schema({
    title: { type: String, required: [true, 'O título é obrigatório'] },
    body: { type: String },
    fileLink: { type: String },
    status: { type: String, enum: Object.keys(ReminderStatusEnum), required: [true, 'O status é obrigatório'] },
    reason: { type: String, enum: Object.keys(NotificationReasonEnum), default: 'UPCOMING_DUE' },
    deliveryStatus: { type: String, enum: Object.keys(NotificationDeliveryStatusEnum), default: 'DELIVERED' },
    deliveredCount: { type: Number, default: 0 },
    dedupeKey: { type: String, default: '' },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'usercollection', default: null },
    dueDate: { type: Date },
    daysBeforeDue: { type: Number, default: 3 },
    activeBill: { type: mongoose.Schema.Types.ObjectId, ref: 'activebillcollection', default: null },
    notifiedAt: { type: Date, default: null },
    created_at: { type: Date, default: Date.now },
    updated_at: { type: Date, default: Date.now }
}, { collection: 'billremindercollection' })

billReminderSchema.pre('save', function (next) {
    const currentDate = new Date()
    this.updated_at = currentDate
    if (!this.created_at)
        this.created_at = currentDate
    next()
})

billReminderSchema.index({ activeBill: 1, notifiedAt: 1 })
billReminderSchema.index({ dedupeKey: 1, notifiedAt: 1 })
billReminderSchema.index({ userId: 1, notifiedAt: -1 })

const BillReminder = mongoose.model('billremindercollection', billReminderSchema, 'billremindercollection')

export { BillReminder }
