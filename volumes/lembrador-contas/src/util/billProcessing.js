import db from '../db.js';
import logger from './logger.js';
import { validateExternalApiUrlAsync } from './urlValidator.js';
import { getBillPeriodKey, getClosedPeriodsFromDb, sortPeriodKeys } from './periodLock.js';

let _processingLock = false;

async function loadSourcesById(Model, bills) {
    const map = new Map();
    if (!bills || bills.length === 0) return map;
    const uniqueIds = Array.from(new Set(bills.map(b => b.valueSourceId).filter(Boolean)));
    if (uniqueIds.length === 0) return map;

    await Promise.all(uniqueIds.map(async (id) => {
        try {
            const doc = await Model.findById(id).lean();
            if (doc) map.set(String(id), doc);
        } catch (err) {
            logger.warn({ err, sourceId: String(id) }, 'Failed to load bill value source');
        }
    }));
    return map;
}

async function runWithConcurrency(items, concurrency, worker) {
    if (items.length === 0) return;
    let nextIndex = 0;
    const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
        while (nextIndex < items.length) {
            const idx = nextIndex++;
            await worker(items[idx]);
        }
    });
    await Promise.all(workers);
}

async function processBills(bills, selectedPeriods, onProgress, options = {}) {
    if (_processingLock) {
        logger.warn('processBills is already running; skipping concurrent invocation');
        return { skipped: true };
    }
    _processingLock = true;
    const emit = typeof onProgress === 'function' ? onProgress : () => {};
    const allowClosedPeriods = Boolean(options?.allowClosedPeriods);
    try {
        const billsSourceTable = bills.filter(bill => db.ValueSourceTypeEnum[bill.valueSourceType]==db.ValueSourceTypeEnum.TABLE)
        const tableMap = await loadSourcesById(db.Table, billsSourceTable)
        let periods
        if (selectedPeriods) {
            try {
                periods = JSON.parse(selectedPeriods)
            } catch {
                const parseError = new Error('Parâmetro periods inválido.')
                parseError.status = 400
                throw parseError
            }
            if (!Array.isArray(periods)) {
                const parseError = new Error('Parâmetro periods deve ser um array.')
                parseError.status = 400
                throw parseError
            }
        } else {
            periods = await getDefaultPeriods(billsSourceTable, tableMap)
        }
        logger.info({ periods, billCount: bills.length }, 'Processing bills')

        const billsSourceEmail = bills.filter(bill => db.ValueSourceTypeEnum[bill.valueSourceType]==db.ValueSourceTypeEnum.EMAIL)
        const billsSourceApi = bills.filter(bill => db.ValueSourceTypeEnum[bill.valueSourceType]==db.ValueSourceTypeEnum.API)

        const nowRef = new Date()
        const nonFuturePeriods = periods.filter(p => !isFuturePeriod(p, nowRef))

        emit({
            stage: 'started',
            billCount: bills.length,
            counts: {
                table: billsSourceTable.length,
                email: billsSourceEmail.length,
                api: billsSourceApi.length,
            },
            periods,
        });

        const promises = [
            findActiveTableBills(billsSourceTable, periods, tableMap).then(res => {
                emit({ stage: 'source_done', source: 'TABLE', count: res.length });
                return res;
            }),
            findActiveEmailBills(billsSourceEmail, nonFuturePeriods).then(res => {
                emit({ stage: 'source_done', source: 'EMAIL', count: res.length });
                return res;
            }),
            findActiveApiBills(billsSourceApi, nonFuturePeriods).then(res => {
                emit({ stage: 'source_done', source: 'API', count: res.length });
                return res;
            }),
        ]
        const activeBills = await runParallel(promises)

        const closedPeriodsSet = allowClosedPeriods ? new Set() : await getClosedPeriodsFromDb();
        const skippedClosedPeriodSet = new Set();
        let skippedClosedCount = 0;
        let savedCount = 0;

        await runWithConcurrency(activeBills, 8, async (activeBill) => {
            const periodKey = getBillPeriodKey(activeBill);
            if (!allowClosedPeriods && periodKey && closedPeriodsSet.has(periodKey)) {
                skippedClosedCount += 1;
                skippedClosedPeriodSet.add(periodKey);
                logger.info({ name: activeBill.name, period: periodKey }, 'Skipped syncing bill for closed period');
                return;
            }

            const now = new Date();
            const setFields = {
                users: activeBill.users,
                name: activeBill.name,
                dueDate: activeBill.dueDate,
                value: activeBill.value,
                icon: activeBill.icon,
                paymentType: activeBill.paymentType,
                referencePeriod: activeBill.referencePeriod,
                updated_at: now,
            };
            if (activeBill.billId) setFields.billId = activeBill.billId;
            if (activeBill.company) setFields.company = activeBill.company;
            if (activeBill.valueSourceType) setFields.valueSourceType = activeBill.valueSourceType;
            if (activeBill.attachmentFilename) setFields.attachmentFilename = activeBill.attachmentFilename;
            if (activeBill.pixCode) setFields.pixCode = activeBill.pixCode;
            if (activeBill.barcode) setFields.barcode = activeBill.barcode;
            if (activeBill.status === 'PAID') setFields.status = 'PAID';

            await db.ActiveBill.findOneAndUpdate(
                { name: activeBill.name, referencePeriod: activeBill.referencePeriod },
                {
                    $set: setFields,
                    $setOnInsert: {
                        status: activeBill.status || 'UNPAID',
                        created_at: now,
                    },
                },
                { upsert: true }
            ).then(() => {
                savedCount += 1;
                emit({
                    stage: 'bill_saved',
                    name: activeBill.name,
                    referencePeriod: activeBill.referencePeriod,
                    value: activeBill.value,
                    hasPdf: Boolean(activeBill.attachmentFilename),
                });
            }).catch((err) => {
                logger.error({ err }, 'Failed to save processed bill')
            })
        });

        const skippedClosedPeriods = sortPeriodKeys(skippedClosedPeriodSet);
        logger.info({ periods, processedBillCount: savedCount, skippedClosedCount, skippedClosedPeriods }, 'Finished processing bills')
        emit({ stage: 'completed', processedCount: savedCount, skippedClosedCount, skippedClosedPeriods });
        return { skipped: false, processedCount: savedCount, skippedClosedCount, skippedClosedPeriods };
    } finally {
        _processingLock = false;
    }
}

function getSum(total, num) {
    return total + ((isNaN(num) || num == undefined) ? 0 : num);
}

async function getDefaultPeriods(billsSourceTable, preloadedTableMap = null) {
    let currentDate = new Date()
    let previousMonthDate = new Date(currentDate.getFullYear(), currentDate.getMonth() - 1, 1)
    let periods = [
        { month: previousMonthDate.getMonth(), year: previousMonthDate.getFullYear() },
        { month: currentDate.getMonth(), year: currentDate.getFullYear()}
    ]

    if (billsSourceTable && billsSourceTable.length > 0) {
        const tableMap = preloadedTableMap || await loadSourcesById(db.Table, billsSourceTable)
        // Only include periods that are the previous month, current month or in the future
        const cutoffYear = previousMonthDate.getFullYear()
        const cutoffMonth = previousMonthDate.getMonth()
        for (const bill of billsSourceTable) {
            const table = tableMap.get(String(bill.valueSourceId))
            if (!table || !table.data) continue
            for (const data of table.data) {
                if (data.period && data.period.month && data.period.year) {
                    const month0 = data.period.month - 1
                    const year = data.period.year
                    // include only if (year, month0) >= (cutoffYear, cutoffMonth)
                    if (year > cutoffYear || (year === cutoffYear && month0 >= cutoffMonth)) {
                        periods.push({ month: month0, year })
                    }
                }
            }
        }
    }

    return deduplicatePeriods(periods)
}

function isFuturePeriod(period, now = new Date()) {
    if (period.year > now.getFullYear()) return true
    if (period.year < now.getFullYear()) return false
    return period.month > now.getMonth()
}

function deduplicatePeriods(periods) {
    const seen = new Set()
    return periods.filter(p => {
        const key = `${p.month}/${p.year}`
        if (seen.has(key)) return false
        seen.add(key)
        return true
    }).sort((a, b) => a.year - b.year || a.month - b.month)
}

async function findActiveTableBills(billsSourceTable, periods, preloadedTableMap = null) {
    logger.debug({ billCount: billsSourceTable.length, periodCount: periods.length }, 'Processing table-backed bills')
    const tableMap = preloadedTableMap || await loadSourcesById(db.Table, billsSourceTable)
    const bills = []
    for (const period of periods) {
        for (const bill of billsSourceTable) {
            const table = tableMap.get(String(bill.valueSourceId))
            const found = buildTableBills(bill, period, table)
            if (found.length > 0) bills.push(...found)
        }
    }
    logger.debug({ resultCount: bills.length }, 'Finished processing table-backed bills')
    return bills
}

function buildTableBills(bill, period, table) {
    logger.debug({ billId: bill._id?.toString(), period }, 'Processing table-backed bill')

    const bills = []
    if (!table) {
        logger.debug({ billId: bill._id?.toString() }, 'Bill table configuration was not found')
        return bills;
    }
            
    let currentPeriodDataIndex = table.data.findIndex(data => filterCurrentPeriodData(data, period))
    
    if (currentPeriodDataIndex < 0) {
        logger.debug({ billId: bill._id?.toString(), period }, 'No table data found for bill period')
        return bills;
    }

    let currentPeriodData = table.data[currentPeriodDataIndex]

    if (!currentPeriodData || !currentPeriodData.period || !currentPeriodData.period.month || !currentPeriodData.period.year) {
        logger.warn({ billId: bill._id?.toString(), period }, 'Invalid table data for bill period')
        return bills;
    }

    let referencePeriod = String(currentPeriodData.period.month).padStart(2, '0') + '/' + currentPeriodData.period.year
    let name = getBillName(bill, currentPeriodDataIndex, table.data.length)
    let users = bill.users
    let dueDate = getDateFromPeriod({ month: currentPeriodData.period.month - 1, year: currentPeriodData.period.year }, bill.dueDay)
    let value = currentPeriodData.value
    let icon = bill.icon
    let paymentType = bill.paymentType
    bills.push(new db.ActiveBill({
        billId: bill._id || null,
        company: bill.company || '',
        valueSourceType: 'TABLE',
        pixCode: bill.pixKey || '',
        users, name, dueDate, value, icon, paymentType, referencePeriod,
    }))

    return bills;
}

function getDateFromPeriod(period, dueDay) {
    return new Date(period.year, period.month, dueDay)
}

function getBillName(bill, currentPeriodDataIndex, totalPeriods) {
    let currentPeriod = currentPeriodDataIndex + 1
    if (db.BillTypeEnum[bill.type]==db.BillTypeEnum.PURCHASE) {
       return `${bill.name} (${currentPeriod}/${totalPeriods})`
    } else {
        return bill.name
    }
}

function filterCurrentPeriodData(data, period) {
    return data.period.month == period.month + 1 
           && data.period.year == period.year
}

async function findActiveEmailBills(billsSourceEmail, periods) {
    logger.debug({ billCount: billsSourceEmail.length, periodCount: periods.length }, 'Processing email-backed bills')
    const emailMap = await loadSourcesById(db.Email, billsSourceEmail)
    const promises = []
    for (const period of periods) {
        for (const bill of billsSourceEmail) {
            promises.push(findEmailBills(bill, period, emailMap.get(String(bill.valueSourceId))))
        }
    }
    const bills = await runParallel(promises)
    logger.debug({ resultCount: bills.length }, 'Finished processing email-backed bills')
    return bills
}

async function findEmailBills(bill, period, preloadedEmail = undefined) {
    let bills = []
    let email = preloadedEmail !== undefined ? preloadedEmail : await db.Email.findById(bill.valueSourceId).lean()
    if (!email) {
        logger.warn({ billId: bill._id?.toString() }, 'Email configuration for bill was not found')
        return bills
    }
    let parsedDataList
    try {
        parsedDataList = await parseEmailData(email, period)
    } catch (err) {
        logger.error({ err, billId: bill._id?.toString(), dataParser: email.dataParser }, 'Failed to parse email-backed bill; marking it as ERROR')
        bills.push(new db.ActiveBill({
            billId: bill._id || null,
            company: bill.company || '',
            valueSourceType: 'EMAIL',
            users: bill.users, name: bill.name,
            dueDate: getDateFromPeriod(period, bill.dueDay),
            icon: bill.icon, paymentType: bill.paymentType,
            referencePeriod: String(period.month + 1).padStart(2, '0') + '/' + period.year,
            status: 'ERROR',
        }))
        return bills
    }

    for (const parsedData of parsedDataList) {
        let users = bill.users
        let fallbackDueDate = getDateFromPeriod(period, bill.dueDay)
        let name = bill.name
        let dueDate = parsedData.dueDate ? parsedData.dueDate : fallbackDueDate
        let value = parsedData?.value
        let icon = bill.icon
        let status = !(dueDate && value) ? 'ERROR' : (parsedData.paid ? 'PAID' : 'UNPAID')
        let paymentType = bill.paymentType
        let referencePeriod = parsedData.referencePeriod || (String(period.month + 1).padStart(2, '0') + '/' + period.year)
        bills.push(new db.ActiveBill({
            billId: bill._id || null,
            company: bill.company || '',
            valueSourceType: 'EMAIL',
            attachmentFilename: parsedData.attachmentFilename || '',
            pixCode: parsedData.pixCode || bill.pixKey || '',
            barcode: parsedData.barcode || '',
            users, name, dueDate, value, icon, status, paymentType, referencePeriod,
        }))
    }
    return bills;
}

async function parseEmailData(email, period) {
    const parserKey = db.DataParserEnum[email.dataParser]
    if (!parserKey) {
        throw new Error(`Unknown data parser '${email.dataParser}' for email '${email.address}'`)
    }
    const parserModule = await import(`../parser/${parserKey}`);
    const parser = parserModule.default || parserModule;
    return parser.fetch(email.address, email.subject, period, {
        cpf: email.cpf,
        matricula: email.matricula,
    })
}

async function findActiveApiBills(billsSourceApi, periods) {
    logger.debug({ billCount: billsSourceApi.length, periodCount: periods.length }, 'Processing API-backed bills')
    const apiMap = await loadSourcesById(db.API, billsSourceApi)
    const promises = []
    for (const period of periods) {
        for (const bill of billsSourceApi) {
            promises.push(findApiBills(bill, period, apiMap.get(String(bill.valueSourceId))))
        }
    }
    const bills = await runParallel(promises)
    logger.debug({ resultCount: bills.length }, 'Finished processing API-backed bills')
    return bills
}

async function findApiBills(bill, period, preloadedApi = undefined) {
    let bills = []
    let api = preloadedApi !== undefined ? preloadedApi : await db.API.findById(bill.valueSourceId).lean()
    if (!api) {
        logger.warn({ billId: bill._id?.toString() }, 'API configuration for bill was not found')
        return bills
    }

    const dueDate = getDateFromPeriod(period, bill.dueDay)
    const referencePeriod = String(period.month + 1).padStart(2, '0') + '/' + period.year

    const urlCheck = await validateExternalApiUrlAsync(api.url)
    if (!urlCheck.valid) {
        logger.warn({ billId: bill._id?.toString(), reason: urlCheck.error }, 'Blocked unsafe API URL')
        bills.push(new db.ActiveBill({ users: bill.users, name: bill.name, dueDate, referencePeriod, icon: bill.icon, paymentType: bill.paymentType, status: 'ERROR' }))
        return bills
    }

    try {
        const fetchOptions = {
            method: api.method,
            signal: AbortSignal.timeout(10000),
            redirect: 'error',
        }
        if (api.body && ['POST', 'PUT'].includes(api.method)) {
            fetchOptions.body = api.body
            fetchOptions.headers = { 'Content-Type': 'application/json' }
        }

        const response = await fetch(api.url, fetchOptions)
        if (!response.ok) {
            logger.error({ statusCode: response.status }, 'Configured bill API returned an unsuccessful response')
            bills.push(new db.ActiveBill({ users: bill.users, name: bill.name, dueDate, referencePeriod, icon: bill.icon, paymentType: bill.paymentType, status: 'ERROR' }))
            return bills
        }

        const data = await response.json()
        const raw = resolveJsonPath(data, api.value)
        const value = parseFloat(raw)
        const status = !isNaN(value) ? 'UNPAID' : 'ERROR'
        bills.push(new db.ActiveBill({
            billId: bill._id || null,
            company: bill.company || '',
            valueSourceType: 'API',
            pixCode: bill.pixKey || '',
            users: bill.users, name: bill.name, dueDate, referencePeriod, value: isNaN(value) ? undefined : value, icon: bill.icon, paymentType: bill.paymentType, status,
        }))
    } catch (error) {
        logger.error({ errorName: error.name }, 'Failed to fetch configured bill API data')
        bills.push(new db.ActiveBill({ users: bill.users, name: bill.name, dueDate, referencePeriod, icon: bill.icon, paymentType: bill.paymentType, status: 'ERROR' }))
    }

    return bills
}

function resolveJsonPath(obj, path) {
    return path.split('.').reduce((acc, key) => acc?.[key], obj)
}

function groupByPaymentType(bills) {
    const groups = bills.reduce((acc, bill) => {
        const type = bill.paymentType || 'PIX'
        if (!acc[type]) acc[type] = []
        acc[type].push(bill)
        return acc
    }, {})

    return Object.keys(groups).map(type => {
        const typeBills = groups[type]
        const total = typeBills.map(b => b.value).reduce(getSum, 0)
        return { type, total, bills: typeBills.sort((a, b) => a.name.localeCompare(b.name)) }
    })
}

async function runParallel(promises) {
    const results = await Promise.all(promises)
    return results.flat()
}

export default {
    getSum,
    groupByPaymentType,
    findActiveTableBills,
    findActiveEmailBills,
    findActiveApiBills,
    processBills,
    getDefaultPeriods,
    resolveJsonPath,
    getBillName,
    getDateFromPeriod,
    filterCurrentPeriodData,
}
