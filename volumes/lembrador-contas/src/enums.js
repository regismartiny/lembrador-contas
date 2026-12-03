export const PeriodFilterEnum = {
    CURRENT_AND_FUTURE: 'Mês atual e futuros',
    LAST_3_MONTHS: 'Últimos 3 meses',
    LAST_6_MONTHS: 'Últimos 6 meses',
    CURRENT_YEAR: 'Este ano',
    ALL: 'Todos'
}

export const StatusEnum = {
    ACTIVE: 'Ativo',
    INACTIVE: 'Inativo'
}

export const HttpMethodEnum = {
    GET: 'GET',
    POST: 'POST',
    PUT: 'PUT',
    DELETE: 'DELETE'
}

export const ValueSourceTypeEnum = {
    TABLE: 'Tabela',
    EMAIL: 'Email',
    API: 'API'
}

export const BillTypeEnum = {
    RECURRENT_SERVICE: 'Serviço Recorrente',
    PURCHASE: 'Compra',
}

export const PaymentTypeEnum = {
    PIX: 'PIX',
    DINHEIRO: 'Dinheiro'
}

export const ActiveBillStatusEnum = {
    UNPAID: 'Não pago',
    PAID: 'Pago',
    ERROR: 'Erro'
}

export const DataTypeEnum = {
    BODY: 'Corpo do email',
    PDF_ATTACHMENT: 'Anexo PDF'
}

export const DataParserEnum = {
    CPFL_EMAIL: 'cpflEmailParser',
    CORSAN_EMAIL: 'corsanEmailParser'
}

export const ReminderStatusEnum = {
    CREATED: 'Criado',
    PAYD: 'Pago',
    CANCELED: 'Cancelado'
}

export const NotificationReasonEnum = {
    UPCOMING_DUE: 'Vencimento próximo',
    DUE_TODAY: 'Vence hoje',
    OVERDUE: 'Conta vencida',
    BILL_SYNCED: 'Nova conta sincronizada',
    SHARED_BILL_PAID: 'Alteração em conta compartilhada',
    PERIOD_CLOSED: 'Período quitado',
    SYNC_FAILED: 'Falha na sincronização',
    DIGEST: 'Resumo periódico',
    TEST: 'Notificação de teste'
}

export const NotificationGroupingEnum = {
    INDIVIDUAL: 'Individual (1 por conta)',
    DAILY_GROUPED: 'Agrupado por envio'
}

export const NotificationBillScopeEnum = {
    MINE: 'Apenas minhas contas',
    ALL: 'Todas as contas da casa'
}

export const NotificationDigestFrequencyEnum = {
    DAILY: 'Diário',
    WEEKLY: 'Semanal'
}

export const NotificationDeliveryStatusEnum = {
    DELIVERED: 'Entregue',
    FAILED: 'Falhou',
    SKIPPED: 'Ignorado'
}
