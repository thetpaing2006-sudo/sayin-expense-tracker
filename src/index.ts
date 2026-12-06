import { Hono } from 'hono'
import { cors } from 'hono/cors'

type Bindings = {
  family_expense_portal_db: D1Database
  family_expense_receipts: R2Bucket
  APPS_SCRIPT_MAIL_URL?: string
  APPS_SCRIPT_MAIL_SECRET?: string
  RESEND_API_KEY?: string
  RESEND_FROM_EMAIL?: string
}

type AuthUser = {
  id: number
  email: string
  display_name: string
}

const app = new Hono<{ Bindings: Bindings; Variables: { user: AuthUser } }>()
app.use('/api/*', cors())

const GLOBAL_ADMIN_EMAIL = 'thetpaing2006@gmail.com'

const DEFAULT_PAYMENT_METHODS = ['Cash', 'KBZPay', 'WavePay', 'Bank Transfer', 'Card']
const DEFAULT_CATEGORIES: Array<{ name: string; entry_type: string }> = [
  { name: 'Salary', entry_type: 'Income' },
  { name: 'Bonus / Side Income', entry_type: 'Income' },
  { name: 'Food & Dining', entry_type: 'Expense' },
  { name: 'Groceries', entry_type: 'Expense' },
  { name: 'Transport & Fuel', entry_type: 'Expense' },
  { name: 'Bills & Utilities', entry_type: 'Expense' },
  { name: 'Shopping', entry_type: 'Expense' },
  { name: 'Health', entry_type: 'Expense' },
  { name: 'Emergency Saving', entry_type: 'Saving' },
  { name: 'Investment', entry_type: 'Saving' },
  { name: 'Saving Withdrawal', entry_type: 'Saving' },
  { name: 'Carry to Next Month', entry_type: 'Expense' },
  { name: 'Carry from Previous Month', entry_type: 'Income' },
]

const DEFAULT_POOLS: Array<{ pool_name: string; default_amount: number; color_tag: string }> = [
  { pool_name: 'Food & Groceries Pool', default_amount: 300000, color_tag: '#10b981' },
  { pool_name: 'Bills & Utilities Pool', default_amount: 150000, color_tag: '#38bdf8' },
  { pool_name: 'Transport & Fuel Pool', default_amount: 150000, color_tag: '#f59e0b' },
  { pool_name: 'Family & Personal Pool', default_amount: 200000, color_tag: '#a855f7' },
]

function normalizeEmail(v: unknown): string {
  return String(v || '').trim().toLowerCase()
}

function toHex(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

async function hashPassword(password: string, saltHex?: string): Promise<{ hashHex: string; saltHex: string }> {
  const saltBytes = saltHex
    ? new Uint8Array(saltHex.match(/.{1,2}/g)!.map((h) => parseInt(h, 16)))
    : crypto.getRandomValues(new Uint8Array(16))

  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  )
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: saltBytes, iterations: 100000, hash: 'SHA-256' },
    keyMaterial,
    256
  )
  return { hashHex: toHex(bits), saltHex: toHex(saltBytes) }
}

let adminSchemaReady = false
let adminSchemaPromise: Promise<void> | null = null
async function ensureAdminTable(db: D1Database) {
  if (adminSchemaReady) return
  if (adminSchemaPromise) return adminSchemaPromise
  adminSchemaPromise = db
    .prepare(
      `CREATE TABLE IF NOT EXISTS admin_users (
         email TEXT PRIMARY KEY,
         added_by TEXT,
         created_at TEXT DEFAULT (datetime('now'))
       )`
    )
    .run()
    .then(() => { adminSchemaReady = true })
    .catch((err) => { adminSchemaPromise = null; throw err })
  return adminSchemaPromise
}

let poolSchemaReady = false
let poolSchemaPromise: Promise<void> | null = null
async function ensureBudgetPoolSchema(db: D1Database) {
  if (poolSchemaReady) return
  if (poolSchemaPromise) return poolSchemaPromise
  poolSchemaPromise = (async () => {

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS budget_pools (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         workspace_id TEXT NOT NULL,
         user_id INTEGER,
         pool_name TEXT NOT NULL,
         default_amount REAL NOT NULL DEFAULT 0,
         color_tag TEXT NOT NULL DEFAULT '#38bdf8',
         is_active INTEGER NOT NULL DEFAULT 1,
         created_at TEXT DEFAULT (datetime('now')),
         UNIQUE(workspace_id, pool_name)
       )`
    )
    .run()

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS budget_pool_overrides (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         workspace_id TEXT NOT NULL,
         pool_id INTEGER NOT NULL,
         tx_month TEXT NOT NULL,
         allocated_amount REAL NOT NULL DEFAULT 0,
         updated_at TEXT DEFAULT (datetime('now')),
         UNIQUE(workspace_id, pool_id, tx_month)
       )`
    )
    .run()

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS cash_reserve_plans (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         workspace_id TEXT NOT NULL,
         tx_month TEXT NOT NULL,
         currency TEXT NOT NULL DEFAULT 'MMK',
         saving_transfer REAL NOT NULL DEFAULT 0,
         carry_forward REAL NOT NULL DEFAULT 0,
         updated_at TEXT DEFAULT (datetime('now')),
         UNIQUE(workspace_id, tx_month)
       )`
    )
    .run()

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS budget_pool_ledgers (
         workspace_id TEXT NOT NULL,
         tx_month TEXT NOT NULL,
         ledger_json TEXT NOT NULL DEFAULT '{}',
         revision INTEGER NOT NULL DEFAULT 1,
         updated_by INTEGER,
         updated_at TEXT NOT NULL DEFAULT (datetime('now')),
         PRIMARY KEY(workspace_id, tx_month)
       )`
    )
    .run()

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS month_closings (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         workspace_id TEXT NOT NULL,
         tx_month TEXT NOT NULL,
         currency TEXT NOT NULL DEFAULT 'MMK',
         total_income REAL NOT NULL DEFAULT 0,
         approved_reserve_withdrawal REAL NOT NULL DEFAULT 0,
         total_pool_allocation REAL NOT NULL DEFAULT 0,
         total_pool_spent REAL NOT NULL DEFAULT 0,
         pool_balance REAL NOT NULL DEFAULT 0,
         next_month_surplus REAL NOT NULL DEFAULT 0,
         closed_by INTEGER,
         closed_at TEXT DEFAULT (datetime('now')),
         UNIQUE(workspace_id, tx_month)
       )`
    )
    .run()

  try {
    await db.prepare("ALTER TABLE cash_reserve_plans ADD COLUMN saving_withdrawal REAL NOT NULL DEFAULT 0").run()
  } catch {
    // Column already exists
  }

  try {
    await db.prepare('ALTER TABLE categories ADD COLUMN default_pool_id INTEGER').run()
  } catch {
    // Column already exists
  }

  try {
    await db.prepare('ALTER TABLE transactions ADD COLUMN pool_id INTEGER').run()
  } catch {
    // Column already exists
  }

  try {
    await db.prepare("ALTER TABLE transactions ADD COLUMN native_currency TEXT NOT NULL DEFAULT 'MMK'").run()
  } catch {
    // Column already exists
  }

  try {
    await db.prepare("ALTER TABLE transactions ADD COLUMN currency TEXT NOT NULL DEFAULT 'MMK'").run()
  } catch {
    // Column already exists
  }
  // Recover older rows first: the old native_currency column contains the real currency.
  // This must run before the workspace-currency fallback because the new currency column defaults to MMK.
  try {
    await db.prepare(`
      UPDATE transactions
      SET currency = UPPER(native_currency)
      WHERE native_currency IS NOT NULL
        AND TRIM(native_currency) <> ''
        AND UPPER(native_currency) <> 'MMK'
        AND (currency IS NULL OR UPPER(currency) = 'MMK')
    `).run()
  } catch {
    // Keep legacy rows readable if this compatibility update is unavailable.
  }

  // Remaining old rows used the workspace currency.
  try {
    await db.prepare(`
      UPDATE transactions
      SET currency = COALESCE((SELECT NULLIF(UPPER(ws.currency), '') FROM workspace_settings ws WHERE ws.workspace_id = transactions.workspace_id), 'MMK')
      WHERE (currency IS NULL OR UPPER(currency) = 'MMK')
        AND UPPER(COALESCE((SELECT NULLIF(UPPER(ws.currency), '') FROM workspace_settings ws WHERE ws.workspace_id = transactions.workspace_id), 'MMK'))
            <> UPPER(COALESCE(currency, 'MMK'))
    `).run()
  } catch {
    // Keep legacy rows readable if the backfill cannot run during deployment.
  }

  try {
    await db.prepare('ALTER TABLE transactions ADD COLUMN native_amount REAL').run()
  } catch {
    // Column already exists
  }

  try {
    await db.prepare('ALTER TABLE transactions ADD COLUMN exchange_rate REAL NOT NULL DEFAULT 1').run()
  } catch {
    // Column already exists
  }

  poolSchemaReady = true
  })()
  try {
    await poolSchemaPromise
  } catch (err) {
    poolSchemaPromise = null
    throw err
  }
}

async function resolveValidDefaultPoolId(db: D1Database, wsId: string, rawPoolId: unknown): Promise<number | null> {
  if (rawPoolId === undefined || rawPoolId === null || String(rawPoolId).trim() === '') {
    return null
  }
  const candidateId = Number(rawPoolId)
  if (!Number.isFinite(candidateId) || candidateId <= 0) {
    return null
  }
  const poolRow = await db
    .prepare('SELECT id FROM budget_pools WHERE id = ? AND workspace_id = ? AND is_active = 1')
    .bind(candidateId, wsId)
    .first<{ id: number }>()
  return poolRow ? Number(poolRow.id) : null
}

async function seedDefaultPoolsForWorkspace(db: D1Database, wsId: string, userId: number) {
  await ensureBudgetPoolSchema(db)
  for (const p of DEFAULT_POOLS) {
    await db
      .prepare(
        `INSERT OR IGNORE INTO budget_pools (workspace_id, user_id, pool_name, default_amount, color_tag, is_active)
         VALUES (?, ?, ?, ?, ?, 1)`
      )
      .bind(wsId, userId, p.pool_name, p.default_amount, p.color_tag)
      .run()
  }
}

async function getPoolsWithBalances(db: D1Database, wsId: string, userId: number, month: string) {
  await ensureBudgetPoolSchema(db)
  const existingCount = await db
    .prepare('SELECT COUNT(*) AS cnt FROM budget_pools WHERE workspace_id = ? AND is_active = 1')
    .bind(wsId)
    .first<{ cnt: number }>()

  if (!existingCount || Number(existingCount.cnt || 0) === 0) {
    await seedDefaultPoolsForWorkspace(db, wsId, userId)
  }

  const targetMonth = month || new Date().toISOString().slice(0, 7)

  const { results: pools } = await db
    .prepare(
      `SELECT p.id, p.workspace_id, p.pool_name, p.default_amount, p.color_tag, p.is_active,
              o.allocated_amount AS override_amount,
              COALESCE(o.allocated_amount, p.default_amount) AS allocated_amount,
              COALESCE(SUM(CASE WHEN t.entry_type = 'Expense' THEN t.amount_mmk ELSE 0 END), 0) AS spent_amount,
              COALESCE(SUM(CASE WHEN t.entry_type = 'Income' THEN t.amount_mmk ELSE 0 END), 0) AS topup_amount
       FROM budget_pools p
       LEFT JOIN budget_pool_overrides o
         ON o.pool_id = p.id AND o.workspace_id = p.workspace_id AND o.tx_month = ?
       LEFT JOIN transactions t
         ON t.pool_id = p.id AND t.workspace_id = p.workspace_id AND t.tx_month = ?
         AND COALESCE(NULLIF(UPPER(t.native_currency), 'MMK'), NULLIF(UPPER(t.currency), ''), 'MMK') = COALESCE(NULLIF(UPPER((SELECT ws.currency FROM workspace_settings ws WHERE ws.workspace_id = p.workspace_id)), ''), 'MMK')
       WHERE p.workspace_id = ? AND p.is_active = 1
       GROUP BY p.id
       ORDER BY p.id ASC`
    )
    .bind(targetMonth, targetMonth, wsId)
    .all<any>()

  return (pools || []).map((row) => {
    const allocated = Number(row.allocated_amount || 0)
    const defaultAmt = Number(row.default_amount || 0)
    const spent = Number(row.spent_amount || 0)
    const topup = Number(row.topup_amount || 0)
    // Income funds the envelope allocation; an Income transaction linked to a
    // pool is informational and must not be added a second time as budget.
    const availableBudget = allocated
    const remainingBalance = availableBudget - spent
    const utilizationPct = availableBudget > 0 ? Math.round((spent / availableBudget) * 1000) / 10 : 0
    const status = remainingBalance < 0 ? 'over_budget' : utilizationPct >= 80 ? 'warning' : 'healthy'

    return {
      id: Number(row.id),
      workspace_id: row.workspace_id,
      pool_name: row.pool_name,
      default_amount: defaultAmt,
      override_amount: row.override_amount !== null && row.override_amount !== undefined ? Number(row.override_amount) : null,
      allocated_amount: allocated,
      topup_amount: topup,
      available_budget: availableBudget,
      spent_amount: spent,
      remaining_balance: remainingBalance,
      utilization_pct: utilizationPct,
      status,
      color_tag: row.color_tag || '#38bdf8',
      month: targetMonth,
    }
  })
}

async function getPoolFundingLimit(db: D1Database, wsId: string, month: string) {
  const settings = await db
    .prepare('SELECT currency FROM workspace_settings WHERE workspace_id = ?')
    .bind(wsId)
    .first<{ currency: string }>()
  const currency = String(settings?.currency || 'MMK').toUpperCase()
  const totalsRow = await db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN t.entry_type = 'Income' AND LOWER(TRIM(COALESCE(t.category, ''))) <> 'carry from previous month' THEN t.amount_mmk ELSE 0 END), 0) AS total_income,
              COALESCE(SUM(CASE WHEN t.entry_type = 'Expense' THEN t.amount_mmk ELSE 0 END), 0) AS total_expense,
              COALESCE(SUM(CASE WHEN t.entry_type = 'Saving' THEN CASE WHEN t.category = 'Saving Withdrawal' THEN -t.amount_mmk ELSE t.amount_mmk END ELSE 0 END), 0) AS total_saving,
              COALESCE(SUM(CASE WHEN t.entry_type = 'Saving' AND LOWER(TRIM(COALESCE(t.category, ''))) = 'saving withdrawal' THEN t.amount_mmk ELSE 0 END), 0) AS transaction_saving_withdrawal,
              COALESCE(SUM(CASE WHEN t.entry_type = 'Income' AND LOWER(TRIM(COALESCE(t.category, ''))) = 'carry from previous month' THEN t.amount_mmk ELSE 0 END), 0) AS transaction_carry
       FROM transactions t
       WHERE t.workspace_id = ?
         AND t.tx_month = ?
         AND COALESCE(NULLIF(UPPER(t.native_currency), 'MMK'), NULLIF(UPPER(t.currency), ''), 'MMK') = ?`
    )
    .bind(wsId, month, currency)
    .first<{ total_income: number; total_expense: number; total_saving: number; transaction_saving_withdrawal: number; transaction_carry: number }>()
  const plan = await db
    .prepare('SELECT saving_withdrawal FROM cash_reserve_plans WHERE workspace_id = ? AND tx_month = ?')
    .bind(wsId, month)
    .first<{ saving_withdrawal: number }>()
  const previousMonth = previousMonthString(month)
  const previousPlan = await db
    .prepare('SELECT carry_forward FROM cash_reserve_plans WHERE workspace_id = ? AND tx_month = ?')
    .bind(wsId, previousMonth)
    .first<{ carry_forward: number }>()
  const income = Number(totalsRow?.total_income || 0)
  const expense = Number(totalsRow?.total_expense || 0)
  const saving = Number(totalsRow?.total_saving || 0)
  const transactionCarry = Math.max(0, Number(totalsRow?.transaction_carry || 0))
  const reserveWithdrawal = Math.max(0, Number(plan?.saving_withdrawal || 0))
  const transactionSavingWithdrawal = Math.max(0, Number(totalsRow?.transaction_saving_withdrawal || 0))
  // A withdrawal may be recorded as a Saving transaction or in the reserve
  // plan. Use the larger source so the same withdrawal is not double-counted.
  const savingWithdrawal = Math.max(reserveWithdrawal, transactionSavingWithdrawal)
  // The auto-created Carry from Previous Month transaction and legacy reserve-plan
  // carry can represent the same amount; count the larger source, not both.
  const carryForward = Math.max(transactionCarry, Math.max(0, Number(previousPlan?.carry_forward || 0)))
  const rawNetBalance = income - expense - saving + transactionCarry
  // A monthly deficit is carried forward as a payable and settled by the
  // following month's actual payment. It must not make the prior month's
  // displayed/spendable balance negative or reduce the grand balance twice.
  const netBalance = Math.max(0, rawNetBalance)
  // Pool allocations are envelopes funded by inflows. Pool expenses are
  // tracked against those envelopes and must not reduce this limit again.
  const total = Math.max(0, income + carryForward + savingWithdrawal)
  return { currency, income, expense, saving, transactionCarry, carryForward, savingWithdrawal, transactionSavingWithdrawal, reserveWithdrawal, rawNetBalance, netBalance, total }
}

function previousMonthString(month: string) {
  const date = new Date(`${month}-01T00:00:00Z`)
  date.setUTCMonth(date.getUTCMonth() - 1)
  return date.toISOString().slice(0, 7)
}

async function getMonthBudgetLock(db: D1Database, wsId: string, month: string) {
  const previousMonth = previousMonthString(month)
  // Month Close is retained only as legacy/history functionality. It is no
  // longer a prerequisite for transactions, Pool allocations, or reserve
  // funding because the old Surplus & Cash Reserve Plan UI is not used.
  return { locked: false, previousMonth }
}

async function getEffectiveMonthPoolTotal(db: D1Database, wsId: string, month: string) {
  const row = await db
    .prepare(
      `SELECT COALESCE(SUM(COALESCE(o.allocated_amount, p.default_amount)), 0) AS total_allocated
       FROM budget_pools p
       LEFT JOIN budget_pool_overrides o
         ON o.pool_id = p.id AND o.workspace_id = p.workspace_id AND o.tx_month = ?
       WHERE p.workspace_id = ? AND p.is_active = 1`
    )
    .bind(month, wsId)
    .first<{ total_allocated: number }>()
  return Math.max(0, Number(row?.total_allocated || 0))
}

async function getEffectivePoolMonthAmount(db: D1Database, wsId: string, poolId: number, month: string) {
  const row = await db
    .prepare(
      `SELECT COALESCE(o.allocated_amount, p.default_amount) AS allocated_amount
       FROM budget_pools p
       LEFT JOIN budget_pool_overrides o
         ON o.pool_id = p.id AND o.workspace_id = p.workspace_id AND o.tx_month = ?
       WHERE p.id = ? AND p.workspace_id = ? AND p.is_active = 1`
    )
    .bind(month, poolId, wsId)
    .first<{ allocated_amount: number }>()
  return Math.max(0, Number(row?.allocated_amount || 0))
}

async function getMonthCloseSnapshot(db: D1Database, wsId: string, month: string) {
  const currencyRow = await db.prepare('SELECT currency FROM workspace_settings WHERE workspace_id = ?').bind(wsId).first<{ currency: string }>()
  const currency = String(currencyRow?.currency || 'MMK').toUpperCase()
  const funding = await getPoolFundingLimit(db, wsId, month)
  const pools = await getPoolsWithBalances(db, wsId, 0, month)
  const reservePlan = await db.prepare('SELECT saving_transfer, carry_forward FROM cash_reserve_plans WHERE workspace_id = ? AND tx_month = ?').bind(wsId, month).first<{ saving_transfer: number; carry_forward: number }>()
  const manualSavingRow = await db.prepare(`SELECT COALESCE(SUM(CASE WHEN category = 'Saving Withdrawal' THEN -amount_mmk ELSE amount_mmk END), 0) AS manual_saving
                                             FROM transactions
                                             WHERE workspace_id = ? AND tx_month = ? AND entry_type = 'Saving'
                                               AND category <> 'Saving Reserve'
                                               AND COALESCE(notes, '') NOT LIKE '%[Sayin Cash Reserve]%'
                                               AND COALESCE(NULLIF(UPPER(native_currency), 'MMK'), NULLIF(UPPER(currency), ''), 'MMK') = ?`)
    .bind(wsId, month, currency).first<{ manual_saving: number }>()
  const expenseRow = await db.prepare(`SELECT COALESCE(SUM(amount_mmk), 0) AS total_expense
                                        FROM transactions
                                        WHERE workspace_id = ? AND tx_month = ? AND entry_type = 'Expense'
                                          AND COALESCE(NULLIF(UPPER(native_currency), 'MMK'), NULLIF(UPPER(currency), ''), 'MMK') = ?`)
    .bind(wsId, month, currency).first<{ total_expense: number }>()
  const totalPoolAllocation = pools.reduce((sum: number, pool: any) => sum + Math.max(0, Number(pool.available_budget || pool.allocated_amount || 0)), 0)
  const totalPoolSpent = pools.reduce((sum: number, pool: any) => sum + Math.max(0, Number(pool.spent_amount || 0)), 0)
  const poolBalance = pools.reduce((sum: number, pool: any) => sum + Math.max(0, Number(pool.remaining_balance || 0)), 0)
  const unallocatedFunding = Math.max(0, funding.total - totalPoolAllocation)
  const reserveDeposit = Math.max(0, Number(reservePlan?.saving_transfer || 0))
  const manualSaving = Math.max(0, Number(manualSavingRow?.manual_saving || 0))
  const totalExpense = Math.max(0, Number(expenseRow?.total_expense || 0))
  const nonPoolExpense = Math.max(0, totalExpense - totalPoolSpent)
  const currentSurplus = Math.max(0, funding.income + funding.carryForward + funding.savingWithdrawal - totalExpense - manualSaving)
  const plannedCarryForward = Math.max(0, Number(reservePlan?.carry_forward || 0))
  const splitRemaining = Math.max(0, currentSurplus - reserveDeposit - plannedCarryForward)
  return {
    currency,
    totalIncome: funding.income,
    approvedReserveWithdrawal: funding.savingWithdrawal,
    totalPoolAllocation,
    totalPoolSpent,
    totalExpense,
    poolBalance,
    unallocatedFunding,
    reserveDeposit,
    manualSaving,
    nonPoolExpense,
    currentSurplus,
    plannedCarryForward,
    splitRemaining,
    nextMonthSurplus: plannedCarryForward,
    pools: pools.map((pool: any) => ({ id: Number(pool.id), pool_name: pool.pool_name, allocated: Number(pool.available_budget || pool.allocated_amount || 0), spent: Number(pool.spent_amount || 0), remaining: Math.max(0, Number(pool.remaining_balance || 0)) }))
  }
}


let walletSchemaReady = false
let walletSchemaPromise: Promise<void> | null = null
async function ensureWalletSchema(db: D1Database) {
  if (walletSchemaReady) return
  if (walletSchemaPromise) return walletSchemaPromise
  walletSchemaPromise = (async () => {
    await db.prepare(`CREATE TABLE IF NOT EXISTS wallet_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL,
      account_name TEXT NOT NULL, account_type TEXT NOT NULL DEFAULT 'Cash',
      payment_method TEXT NOT NULL DEFAULT 'Cash', owner_name TEXT NOT NULL DEFAULT '',
      currency TEXT NOT NULL DEFAULT 'MMK', actual_balance REAL NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1, created_by INTEGER, created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')), UNIQUE(workspace_id, account_name)
    )`).run()
    await db.prepare(`CREATE TABLE IF NOT EXISTS wallet_reconciliations (
      id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL, wallet_id INTEGER NOT NULL,
      previous_balance REAL NOT NULL, counted_balance REAL NOT NULL, variance REAL NOT NULL,
      notes TEXT, reconciled_by INTEGER, reconciled_at TEXT DEFAULT (datetime('now'))
    )`).run()
    await db.prepare(`CREATE TABLE IF NOT EXISTS wallet_movements (
      id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL, wallet_id INTEGER NOT NULL,
      transaction_id INTEGER, movement_type TEXT NOT NULL, amount REAL NOT NULL,
      currency TEXT NOT NULL DEFAULT 'MMK', description TEXT, transfer_group TEXT,
      created_by INTEGER, created_at TEXT DEFAULT (datetime('now'))
    )`).run()
    let addedPaymentMethodColumn = false
    try {
      await db.prepare("ALTER TABLE wallet_accounts ADD COLUMN payment_method TEXT NOT NULL DEFAULT 'Cash'").run()
      addedPaymentMethodColumn = true
    } catch (err: any) {
      if (!String(err?.message || '').toLowerCase().includes('duplicate column')) throw err
    }
    // Existing wallets predate payment_method. Derive it once from the legacy account type.
    await db.prepare(`UPDATE wallet_accounts
      SET payment_method = CASE
        WHEN lower(replace(replace(trim(account_type), ' ', ''), '-', '')) IN ('bank', 'banktransfer') THEN 'Bank Transfer'
        WHEN lower(replace(replace(trim(account_type), ' ', ''), '-', '')) IN ('kbzpay', 'kbz') THEN 'KBZPay'
        WHEN lower(replace(replace(trim(account_type), ' ', ''), '-', '')) IN ('wavepay', 'wave') THEN 'WavePay'
        WHEN lower(trim(account_type)) = 'card' THEN 'Card'
        WHEN trim(account_type) = '' THEN 'Cash'
        ELSE trim(account_type)
      END
      WHERE ${addedPaymentMethodColumn ? "1 = 1" : "payment_method IS NULL OR trim(payment_method) = ''"}`).run()
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_wallet_movements_account ON wallet_movements(workspace_id, wallet_id, id DESC)').run()
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_wallet_movements_transaction ON wallet_movements(workspace_id, transaction_id)').run()
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_wallet_reconciliations_account ON wallet_reconciliations(workspace_id, wallet_id, id DESC)').run()
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_wallet_accounts_matching ON wallet_accounts(workspace_id, owner_name, payment_method, currency)').run()
    try { await db.prepare('ALTER TABLE transactions ADD COLUMN wallet_id INTEGER').run() } catch (err: any) {
      if (!String(err?.message || '').toLowerCase().includes('duplicate column')) throw err
    }
    walletSchemaReady = true
  })()
  try { await walletSchemaPromise } catch (err) { walletSchemaPromise = null; throw err }
}

function normalizedWalletText(value: unknown): string {
  return String(value || '').trim().replace(/\s+/g, ' ').toLocaleLowerCase()
}

function normalizePaymentMethod(value: unknown): string {
  const raw = String(value || '').trim()
  const key = raw.toLocaleLowerCase().replace(/[\s_-]+/g, '')
  if (!key || key === 'cash') return 'Cash'
  if (key === 'bank' || key === 'banktransfer' || key === 'transfer') return 'Bank Transfer'
  if (key === 'kbz' || key === 'kbzpay') return 'KBZPay'
  if (key === 'wave' || key === 'wavepay') return 'WavePay'
  if (key === 'card') return 'Card'
  return raw.replace(/\s+/g, ' ')
}

function isSyntheticWalletTransaction(tx: any): boolean {
  const category = normalizedWalletText(tx?.category)
  const notes = String(tx?.notes || '')
  return category === 'carry to next month'
    || category === 'carry from previous month'
    || category === 'saving reserve'
    || notes.startsWith('[Sayin Carry Forward]')
    || notes.startsWith('[Sayin Retro Settlement]')
    || notes.startsWith('[Sayin Cash Reserve]')
}

function isWalletEligibleTransaction(tx: any): boolean {
  return !isSyntheticWalletTransaction(tx) && ['income', 'expense', 'saving'].includes(String(tx?.entry_type || '').toLowerCase())
}

function transactionWalletAmount(tx: any): number {
  if (tx?.wallet_id === null || tx?.wallet_id === undefined || isSyntheticWalletTransaction(tx)) return 0
  const amount = Math.abs(Number(tx?.amount_mmk || 0))
  if (!amount) return 0
  const type = String(tx.entry_type || '').toLowerCase()
  if (type === 'income') return amount
  if (type === 'expense') return -amount
  // Saving only earmarks part of the account's money; the cash itself stays in the wallet, so the tracked
  // balance is unchanged (it keeps matching the real KBZPay/bank/cash balance when reconciled).
  return 0
}

// Net amount a Saving transaction earmarks inside its wallet: deposit +, withdrawal -.
function savingEarmarkAmount(tx: any): number {
  if (tx?.wallet_id === null || tx?.wallet_id === undefined || isSyntheticWalletTransaction(tx)) return 0
  const amount = Math.abs(Number(tx?.amount_mmk || 0))
  if (!amount || String(tx?.entry_type || '').toLowerCase() !== 'saving') return 0
  return /withdraw|withdrawal|release|cash out/.test(normalizedWalletText(tx?.category)) ? -amount : amount
}

const WALLET_MATCH_ERROR = 'No unique wallet matches this member, payment method, and currency. Choose a wallet account or choose No link.'
const WALLET_AMBIGUOUS_ERROR = 'Multiple wallets match this member, payment method, and currency. Choose a wallet account or choose No link.'

async function resolveAutoWallet(db: D1Database, wsId: string, tx: any): Promise<number | null> {
  if (!isWalletEligibleTransaction(tx) || !normalizedWalletText(tx?.member_name)) return null
  const member = normalizedWalletText(tx.member_name)
  const paymentMethod = normalizePaymentMethod(tx.payment_method)
  const currency = String(tx.currency || 'MMK').toUpperCase()
  const { results } = await db.prepare(`SELECT id, owner_name, payment_method, currency
    FROM wallet_accounts
    WHERE workspace_id = ? AND is_active = 1 AND currency = ? AND trim(owner_name) <> ''`)
    .bind(wsId, currency).all<any>()
  const matches = (results || []).filter((row: any) =>
    normalizedWalletText(row.owner_name) === member
    && normalizedWalletText(normalizePaymentMethod(row.payment_method)) === normalizedWalletText(paymentMethod)
    && String(row.currency || '').toUpperCase() === currency)
  if (matches.length === 1) return Number(matches[0].id)
  if (matches.length > 1) throw new Error(WALLET_AMBIGUOUS_ERROR)
  throw new Error(WALLET_MATCH_ERROR)
}

async function validateWalletSelection(db: D1Database, wsId: string, walletValue: any, currency: string): Promise<number | null> {
  if (walletValue === null || walletValue === undefined || String(walletValue).trim() === '') return null
  const walletId = Number(walletValue)
  if (!Number.isSafeInteger(walletId) || walletId < 1) throw new Error('Invalid wallet account')
  await ensureWalletSchema(db)
  const account = await db.prepare('SELECT id, currency FROM wallet_accounts WHERE id = ? AND workspace_id = ? AND is_active = 1').bind(walletId, wsId).first<{ id: number; currency: string }>()
  if (!account) throw new Error('Wallet account not found')
  if (String(account.currency).toUpperCase() !== String(currency).toUpperCase()) throw new Error(`Wallet currency (${account.currency}) must match transaction currency (${currency}).`)
  return walletId
}

function sameWalletMatchContext(a: any, b: any): boolean {
  return normalizedWalletText(a?.member_name) === normalizedWalletText(b?.member_name)
    && normalizedWalletText(normalizePaymentMethod(a?.payment_method)) === normalizedWalletText(normalizePaymentMethod(b?.payment_method))
    && String(a?.currency || 'MMK').toUpperCase() === String(b?.currency || 'MMK').toUpperCase()
}

async function resolveTransactionWallet(
  db: D1Database,
  wsId: string,
  body: Record<string, any>,
  tx: any,
  existing?: any
): Promise<number | null> {
  if (body.wallet_id !== undefined) {
    if (body.wallet_id === null) return null
    return validateWalletSelection(db, wsId, body.wallet_id, tx.currency)
  }
  if (!isWalletEligibleTransaction(tx)) return null
  if (existing?.wallet_id && sameWalletMatchContext(existing, tx)) {
    return validateWalletSelection(db, wsId, Number(existing.wallet_id), tx.currency)
  }
  return resolveAutoWallet(db, wsId, tx)
}

type WalletTransitionId = number | 'last_insert_rowid()'
function walletTransitionStatements(
  db: D1Database,
  wsId: string,
  userId: number,
  txId: WalletTransitionId,
  previous: any | null,
  next: any | null
): any[] {
  const entries: Array<{ tx: any; sign: number; description: string }> = []
  if (previous) entries.push({ tx: previous, sign: -1, description: 'Transaction edit/delete reversal' })
  if (next) entries.push({ tx: next, sign: 1, description: 'Transaction wallet movement' })
  const statements: any[] = []
  for (const item of entries) {
    const walletId = Number(item.tx?.wallet_id || 0)
    const delta = transactionWalletAmount(item.tx) * item.sign
    if (!walletId || !delta) continue
    const currency = String(item.tx.currency || 'MMK').toUpperCase()
    const movementType = item.sign < 0 ? 'transaction_reversal' : (delta > 0 ? 'transaction_in' : 'transaction_out')
    const description = `${item.description}: ${String(item.tx.entry_type || '')} · ${String(item.tx.category || '')}`.trim()
    const idSql = txId === 'last_insert_rowid()' ? 'last_insert_rowid()' : '?'
    const idArgs = txId === 'last_insert_rowid()' ? [] : [txId]
    statements.push(db.prepare(`UPDATE wallet_accounts SET actual_balance = actual_balance + ?, updated_at = datetime('now')
      WHERE id = ? AND workspace_id = ? AND is_active = 1 AND currency = ?`).bind(delta, walletId, wsId, currency))
    statements.push(db.prepare(`INSERT INTO wallet_movements (workspace_id, wallet_id, transaction_id, movement_type, amount, currency, description, created_by)
      VALUES (?, ?, ${idSql}, ?, ?, ?, ?, ?)`).bind(wsId, walletId, ...idArgs, movementType, delta, currency, description, userId))

  }
  return statements
}

async function isPortalAdmin(db: D1Database, email: string): Promise<boolean> {
  const clean = normalizeEmail(email)
  if (!clean) return false
  if (clean === GLOBAL_ADMIN_EMAIL) return true

  await ensureAdminTable(db)
  const row = await db
    .prepare('SELECT email FROM admin_users WHERE lower(email) = ?')
    .bind(clean)
    .first<{ email: string }>()
  return Boolean(row)
}

async function seedWorkspaceForUser(db: D1Database, userId: number, wsId: string, wsName: string, members: string[]) {
  await db
    .prepare(
      `INSERT OR IGNORE INTO workspace_settings (workspace_id, user_id, workspace_name, currency, members_json, payment_methods_json)
       VALUES (?, ?, ?, 'MMK', ?, ?)`
    )
    .bind(wsId, userId, wsName, JSON.stringify(members), JSON.stringify(DEFAULT_PAYMENT_METHODS))
    .run()

  await db
    .prepare(
      `INSERT OR IGNORE INTO workspace_members (workspace_id, user_id, role)
       VALUES (?, ?, 'owner')`
    )
    .bind(wsId, userId)
    .run()

  for (const cat of DEFAULT_CATEGORIES) {
    await db
      .prepare(
        `INSERT OR IGNORE INTO categories (workspace_id, user_id, name, entry_type, is_active)
         VALUES (?, ?, ?, ?, 1)`
      )
      .bind(wsId, userId, cat.name, cat.entry_type)
      .run()
  }

  await seedDefaultPoolsForWorkspace(db, wsId, userId)
}

async function addMemberNameToSettings(db: D1Database, wsId: string, memberName: string) {
  const sRow = await db
    .prepare('SELECT members_json FROM workspace_settings WHERE workspace_id = ?')
    .bind(wsId)
    .first<{ members_json: string }>()
  if (sRow?.members_json) {
    const arr: string[] = JSON.parse(sRow.members_json)
    if (!arr.includes(memberName)) {
      arr.push(memberName)
      await db
        .prepare("UPDATE workspace_settings SET members_json = ?, updated_at = datetime('now') WHERE workspace_id = ?")
        .bind(JSON.stringify(arr), wsId)
        .run()
    }
  }
}

async function getUserFromRequest(c: any): Promise<AuthUser | null> {
  const authHeader = c.req.header('Authorization') || ''
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : ''
  if (!token) return null

  const row = await c.env.family_expense_portal_db
    .prepare(
      `SELECT u.id, u.email, u.display_name
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token = ? AND s.expires_at > datetime('now')`
    )
    .bind(token)
    .first() as AuthUser | null

  return row || null
}

async function hasWorkspaceAccess(db: D1Database, wsId: string, user: AuthUser): Promise<boolean> {
  if (await isPortalAdmin(db, user.email)) {
    return true
  }

  const mem = await db
    .prepare('SELECT id FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
    .bind(wsId, user.id)
    .first()
  if (mem) return true

  const owned = await db
    .prepare('SELECT workspace_id FROM workspace_settings WHERE workspace_id = ? AND user_id = ?')
    .bind(wsId, user.id)
    .first()
  if (owned) {
    await db
      .prepare("INSERT OR IGNORE INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'owner')")
      .bind(wsId, user.id)
      .run()
    return true
  }
  return false
}

app.use('/api/*', async (c, next) => {
  if (['/api/auth/register', '/api/auth/login', '/api/auth/forgot-password', '/api/auth/reset-password'].includes(c.req.path)) {
    return next()
  }
  const user = await getUserFromRequest(c)
  if (!user) return c.json({ error: 'Unauthorized. Please sign in.' }, 401)
  c.set('user', user)
  return next()
})

app.use('/api/admin/*', async (c, next) => {
  const user = c.get('user')
  const allowed = await isPortalAdmin(c.env.family_expense_portal_db, user.email)
  if (!allowed) {
    return c.json({ error: 'Forbidden. Portal Admin access required.' }, 403)
  }
  return next()
})

app.get('/', (c) => c.text('Expense Portal Shared Workspace API is running'))

app.post('/api/auth/register', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const email = normalizeEmail(body.email)
  const displayName = String(body.display_name || '').trim() || email.split('@')[0] || 'User'
  const password = String(body.password || '')
  const inviteToken = String(body.invite_token || '').trim()

  if (!email || !email.includes('@') || password.length < 6) {
    return c.json({ error: 'Valid email and password (min 6 chars) are required' }, 400)
  }

  const existing = await c.env.family_expense_portal_db
    .prepare('SELECT id FROM users WHERE email = ?')
    .bind(email)
    .first()
  if (existing) return c.json({ error: 'Email already registered' }, 409)

  const { hashHex, saltHex } = await hashPassword(password)
  const ins = await c.env.family_expense_portal_db
    .prepare('INSERT INTO users (email, display_name, password_hash, password_salt) VALUES (?, ?, ?, ?)')
    .bind(email, displayName, hashHex, saltHex)
    .run()

  const userId = Number(ins.meta.last_row_id)
  const wsId = `family_${userId}`
  await seedWorkspaceForUser(c.env.family_expense_portal_db, userId, wsId, `${displayName}'s Family Space`, [displayName])

  const pendingInvites = inviteToken
    ? await c.env.family_expense_portal_db
        .prepare(
          `SELECT id, workspace_id FROM workspace_invites
           WHERE status = 'pending' AND (token = ? OR invited_email = ?)`
        )
        .bind(inviteToken, email)
        .all<{ id: number; workspace_id: string }>()
    : await c.env.family_expense_portal_db
        .prepare(
          `SELECT id, workspace_id FROM workspace_invites
           WHERE status = 'pending' AND invited_email = ?`
        )
        .bind(email)
        .all<{ id: number; workspace_id: string }>()

  let joinedWorkspaceId: string | null = null
  for (const inv of pendingInvites.results || []) {
    await c.env.family_expense_portal_db
      .prepare("INSERT OR IGNORE INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'member')")
      .bind(inv.workspace_id, userId)
      .run()

    await addMemberNameToSettings(c.env.family_expense_portal_db, inv.workspace_id, displayName)

    await c.env.family_expense_portal_db
      .prepare("UPDATE workspace_invites SET status = 'accepted' WHERE id = ?")
      .bind(inv.id)
      .run()

    if (!joinedWorkspaceId) joinedWorkspaceId = inv.workspace_id
  }

  const token = crypto.randomUUID() + '-' + crypto.randomUUID()
  await c.env.family_expense_portal_db
    .prepare("INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, datetime('now', '+30 days'))")
    .bind(token, userId)
    .run()

  return c.json(
    {
      token,
      user: { id: userId, email, display_name: displayName },
      default_workspace_id: joinedWorkspaceId || wsId,
      joined_workspace_id: joinedWorkspaceId,
    },
    201
  )
})

app.post('/api/auth/login', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const email = normalizeEmail(body.email)
  const password = String(body.password || '')
  if (!email || !password) return c.json({ error: 'Email and password are required' }, 400)

  const userRow = await c.env.family_expense_portal_db
    .prepare('SELECT id, email, display_name, password_hash, password_salt FROM users WHERE email = ?')
    .bind(email)
    .first<{ id: number; email: string; display_name: string; password_hash: string; password_salt: string }>()
  if (!userRow) return c.json({ error: 'Invalid email or password' }, 401)

  const { hashHex } = await hashPassword(password, userRow.password_salt)
  if (hashHex !== userRow.password_hash) return c.json({ error: 'Invalid email or password' }, 401)

  const token = crypto.randomUUID() + '-' + crypto.randomUUID()
  await c.env.family_expense_portal_db
    .prepare("INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, datetime('now', '+30 days'))")
    .bind(token, userRow.id)
    .run()

  return c.json({
    token,
    user: { id: userRow.id, email: userRow.email, display_name: userRow.display_name },
    default_workspace_id: `family_${userRow.id}`,
  })
})


async function ensurePasswordResetLimits(db: D1Database) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS password_reset_limits (
    email TEXT NOT NULL, ip TEXT NOT NULL, kind TEXT NOT NULL,
    attempt_count INTEGER NOT NULL DEFAULT 0, window_started_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY(email, ip, kind)
  )`).run()
}

async function checkPasswordResetLimit(db: D1Database, email: string, ip: string, kind: string, maxAttempts: number) {
  await ensurePasswordResetLimits(db)
  const row = await db.prepare(`SELECT attempt_count, window_started_at FROM password_reset_limits WHERE email = ? AND ip = ? AND kind = ?`)
    .bind(email, ip, kind).first<{ attempt_count: number; window_started_at: string }>()
  if (row && Number(row.attempt_count) >= maxAttempts) {
    const age = await db.prepare(`SELECT (julianday('now') - julianday(?)) * 1440 AS minutes`).bind(row.window_started_at).first<{ minutes: number }>()
    if (Number(age?.minutes || 0) < 15) return false
  }
  await db.prepare(`INSERT INTO password_reset_limits (email, ip, kind, attempt_count, window_started_at) VALUES (?, ?, ?, 1, datetime('now'))
    ON CONFLICT(email, ip, kind) DO UPDATE SET
      attempt_count = CASE WHEN (julianday('now') - julianday(password_reset_limits.window_started_at)) * 1440 >= 15 THEN 1 ELSE password_reset_limits.attempt_count + 1 END,
      window_started_at = CASE WHEN (julianday('now') - julianday(password_reset_limits.window_started_at)) * 1440 >= 15 THEN datetime('now') ELSE password_reset_limits.window_started_at END`)
    .bind(email, ip, kind).run()
  return true
}

app.post('/api/auth/forgot-password', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const email = normalizeEmail(body.email)
  if (!email) return c.json({ error: 'Email is required' }, 400)
  const db = c.env.family_expense_portal_db
  const ip = c.req.header('CF-Connecting-IP') || 'unknown'
  if (!(await checkPasswordResetLimit(db, ip, ip, 'request-ip', 20)) || !(await checkPasswordResetLimit(db, email, ip, 'request', 3))) return c.json({ error: 'Too many reset requests. Try again later.' }, 429)
  if (!c.env.RESEND_API_KEY && (!c.env.APPS_SCRIPT_MAIL_URL || !c.env.APPS_SCRIPT_MAIL_SECRET)) return c.json({ error: 'Password reset email service is temporarily unavailable.' }, 503)

  const userRow = await c.env.family_expense_portal_db
    .prepare('SELECT id FROM users WHERE email = ?')
    .bind(email)
    .first()
  // Keep the response indistinguishable for known and unknown addresses.
  if (!userRow) return c.json({ success: true, message: 'If an account exists for that address, reset instructions will be sent.' })

  const random = new Uint32Array(1)
  crypto.getRandomValues(random)
  const resetCode = String(100000 + (random[0] % 900000))
  await c.env.family_expense_portal_db
    .prepare(
      `INSERT INTO password_resets (email, code, expires_at, used)
       VALUES (?, ?, datetime('now', '+15 minutes'), 0)`
    )
    .bind(email, resetCode)
    .run()

  if (c.env.APPS_SCRIPT_MAIL_URL && c.env.APPS_SCRIPT_MAIL_SECRET) {
    const relayRes = await fetch(c.env.APPS_SCRIPT_MAIL_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        secret: c.env.APPS_SCRIPT_MAIL_SECRET || '',
        to: email,
        code: resetCode,
        subject: 'Sayin Password Reset Code',
        html: `<p>Your Sayin password reset code is: <strong style="font-size:18px;">${resetCode}</strong></p><p>This code expires in 15 minutes.</p>`,
      }),
    })
    const relayData = await relayRes.json().catch(() => ({ ok: false })) as { ok?: boolean; error?: string }
    if (!relayRes.ok || !relayData.ok) {
      return c.json({ error: `Email relay failed: ${relayData.error || relayRes.status}` }, 502)
    }
    return c.json({ success: true, message: 'Reset code sent to your email (valid 15 minutes)' })
  }

  if (c.env.RESEND_API_KEY) {
    const fromAddr = c.env.RESEND_FROM_EMAIL || 'onboarding@resend.dev'
    const mailRes = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${c.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: fromAddr,
        to: [email],
        subject: 'Sayin Password Reset Code',
        html: `<p>Your password reset code is: <strong>${resetCode}</strong></p><p>This code expires in 15 minutes.</p>`,
      }),
    })
    if (!mailRes.ok) {
      const errText = await mailRes.text().catch(() => '')
      return c.json({ error: `Email failed: ${errText || mailRes.status}` }, 502)
    }
    return c.json({ success: true, message: 'Reset code sent to your email (valid 15 minutes)' })
  }

  // Fail closed: never disclose a reset code in an unauthenticated API response.
  return c.json({ error: 'Password reset email delivery is not configured.' }, 503)
})

app.post('/api/auth/reset-password', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const email = normalizeEmail(body.email)
  const resetCode = String(body.code || '').trim()
  const newPassword = String(body.new_password || '')

  if (!email || !resetCode || newPassword.length < 6) {
    return c.json({ error: 'Email, reset code, and new password (min 6 chars) are required' }, 400)
  }

  const db = c.env.family_expense_portal_db
  const ip = c.req.header('CF-Connecting-IP') || 'unknown'
  if (!(await checkPasswordResetLimit(db, ip, ip, 'verify-ip', 30)) || !(await checkPasswordResetLimit(db, email, ip, 'verify', 5))) return c.json({ error: 'Too many invalid reset attempts. Try again later.' }, 429)
  const resetRow = await c.env.family_expense_portal_db
    .prepare(
      `SELECT id FROM password_resets
       WHERE email = ? AND code = ? AND used = 0 AND expires_at > datetime('now')
       ORDER BY id DESC LIMIT 1`
    )
    .bind(email, resetCode)
    .first<{ id: number }>()

  if (!resetRow) {
    return c.json({ error: 'Invalid or expired reset code' }, 400)
  }
  await db.prepare(`DELETE FROM password_reset_limits WHERE email = ? AND ip = ? AND kind = 'verify'`).bind(email, ip).run()

  const userRow = await c.env.family_expense_portal_db
    .prepare('SELECT id FROM users WHERE email = ?')
    .bind(email)
    .first<{ id: number }>()
  if (!userRow) return c.json({ error: 'User not found' }, 404)

  const { hashHex, saltHex } = await hashPassword(newPassword)
  await c.env.family_expense_portal_db
    .prepare('UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?')
    .bind(hashHex, saltHex, userRow.id)
    .run()

  await c.env.family_expense_portal_db
    .prepare('UPDATE password_resets SET used = 1 WHERE id = ?')
    .bind(resetRow.id)
    .run()

  await c.env.family_expense_portal_db
    .prepare('DELETE FROM sessions WHERE user_id = ?')
    .bind(userRow.id)
    .run()

  return c.json({ success: true, message: 'Password updated. Please sign in.' })
})

app.get('/api/auth/me', async (c) => c.json({ user: c.get('user') }))

app.post('/api/auth/logout', async (c) => {
  const authHeader = c.req.header('Authorization') || ''
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : ''
  if (token) await c.env.family_expense_portal_db.prepare('DELETE FROM sessions WHERE token = ?').bind(token).run()
  return c.json({ success: true })
})

app.get('/api/workspaces', async (c) => {
  const user = c.get('user')
  if (await isPortalAdmin(c.env.family_expense_portal_db, user.email)) {
    const { results } = await c.env.family_expense_portal_db
      .prepare(
        `SELECT ws.workspace_id,
                'admin' AS role,
                COALESCE(ws.workspace_name, ws.workspace_id) AS workspace_name,
                COALESCE(ws.currency, 'MMK') AS currency
         FROM workspace_settings ws
         ORDER BY ws.workspace_id ASC`
      )
      .all()
    return c.json({ data: results })
  }

  const { results } = await c.env.family_expense_portal_db
    .prepare(
      `SELECT wm.workspace_id, wm.role,
              COALESCE(ws.workspace_name, wm.workspace_id) AS workspace_name,
              COALESCE(ws.currency, 'MMK') AS currency
       FROM workspace_members wm
       LEFT JOIN workspace_settings ws ON ws.workspace_id = wm.workspace_id
       WHERE wm.user_id = ?
       ORDER BY wm.id ASC`
    )
    .bind(user.id)
    .all()

  return c.json({ data: results })
})

app.post('/api/workspaces', async (c) => {
  const user = c.get('user')
  const body = await c.req.json().catch(() => ({}))
  const rawId = String(body.workspace_id || '').trim().replace(/[^a-zA-Z0-9_-]/g, '_')
  const wsId = rawId || `space_${user.id}_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`
  const wsName = String(body.workspace_name || wsId).trim() || wsId
  if (wsId.length > 80 || wsName.length > 120) return c.json({ error: 'Workspace ID or name is too long' }, 400)
  const db = c.env.family_expense_portal_db
  const existing = await db.prepare(`SELECT workspace_id FROM workspace_settings WHERE workspace_id = ? UNION SELECT workspace_id FROM workspace_members WHERE workspace_id = ? UNION SELECT workspace_id FROM transactions WHERE workspace_id = ? LIMIT 1`).bind(wsId, wsId, wsId).first()
  if (existing) return c.json({ error: 'That workspace ID is already in use. Choose another ID.', code: 'WORKSPACE_ID_EXISTS' }, 409)
  // Insert the unique workspace row first; unlike INSERT OR IGNORE this cannot silently
  // add a caller as owner of an existing workspace during concurrent requests.
  try {
    await db.prepare(`INSERT INTO workspace_settings (workspace_id, user_id, workspace_name, currency, members_json, payment_methods_json)
      VALUES (?, ?, ?, 'MMK', ?, ?)`)
      .bind(wsId, user.id, wsName, JSON.stringify([user.display_name]), JSON.stringify(DEFAULT_PAYMENT_METHODS)).run()
  } catch (err: any) {
    if (String(err?.message || '').includes('UNIQUE')) return c.json({ error: 'That workspace ID is already in use. Choose another ID.', code: 'WORKSPACE_ID_EXISTS' }, 409)
    throw err
  }
  await db.prepare("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'owner')").bind(wsId, user.id).run()
  for (const cat of DEFAULT_CATEGORIES) {
    await db.prepare(`INSERT OR IGNORE INTO categories (workspace_id, user_id, name, entry_type, is_active) VALUES (?, ?, ?, ?, 1)`)
      .bind(wsId, user.id, cat.name, cat.entry_type).run()
  }
  await seedDefaultPoolsForWorkspace(db, wsId, user.id)
  return c.json({ success: true, workspace_id: wsId, workspace_name: wsName }, 201)
})

app.get('/api/workspaces/:wsId/members', async (c) => {
  const user = c.get('user')
  const wsId = c.req.param('wsId')
  if (!(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) {
    return c.json({ error: 'Forbidden' }, 403)
  }

  const { results } = await c.env.family_expense_portal_db
    .prepare(
      `SELECT wm.user_id, wm.role, u.email, u.display_name
       FROM workspace_members wm
       JOIN users u ON u.id = wm.user_id
       WHERE wm.workspace_id = ?
       ORDER BY wm.id ASC`
    )
    .bind(wsId)
    .all()

  return c.json({ data: results })
})

app.post('/api/workspaces/:wsId/members', async (c) => {
  const user = c.get('user')
  const wsId = c.req.param('wsId')
  if (!(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) {
    return c.json({ error: 'Forbidden' }, 403)
  }

  const body = await c.req.json().catch(() => ({}))
  const email = normalizeEmail(body.email)
  if (!email) return c.json({ error: 'Member email is required' }, 400)

  const targetUser = await c.env.family_expense_portal_db
    .prepare('SELECT id, email, display_name FROM users WHERE email = ?')
    .bind(email)
    .first<{ id: number; email: string; display_name: string }>()
  if (!targetUser) return c.json({ error: 'No account found with that email. Ask them to sign up first.' }, 404)

  await c.env.family_expense_portal_db
    .prepare("INSERT OR IGNORE INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'member')")
    .bind(wsId, targetUser.id)
    .run()

  await addMemberNameToSettings(c.env.family_expense_portal_db, wsId, targetUser.display_name)

  return c.json({ success: true, member: targetUser }, 201)
})

app.post('/api/workspaces/:wsId/invites', async (c) => {
  const user = c.get('user')
  const wsId = c.req.param('wsId')
  if (!(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) {
    return c.json({ error: 'Forbidden' }, 403)
  }

  const body = await c.req.json().catch(() => ({}))
  const email = normalizeEmail(body.email)
  const appUrl = String(body.app_url || 'https://family-expense-portal-ui.pages.dev').replace(/\/+$/, '')
  if (!email || !email.includes('@')) {
    return c.json({ error: 'Valid email is required' }, 400)
  }

  const wsRow = await c.env.family_expense_portal_db
    .prepare('SELECT workspace_name FROM workspace_settings WHERE workspace_id = ?')
    .bind(wsId)
    .first<{ workspace_name: string }>()
  const wsName = wsRow?.workspace_name || wsId

  const existingUser = await c.env.family_expense_portal_db
    .prepare('SELECT id, email, display_name FROM users WHERE email = ?')
    .bind(email)
    .first<{ id: number; email: string; display_name: string }>()

  if (existingUser) {
    await c.env.family_expense_portal_db
      .prepare("INSERT OR IGNORE INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'member')")
      .bind(wsId, existingUser.id)
      .run()
    await addMemberNameToSettings(c.env.family_expense_portal_db, wsId, existingUser.display_name)
  }

  const inviteToken = crypto.randomUUID()
  const registerLink = `${appUrl}/?invite=${encodeURIComponent(inviteToken)}&email=${encodeURIComponent(email)}`

  await c.env.family_expense_portal_db
    .prepare(
      `INSERT INTO workspace_invites (workspace_id, invited_email, inviter_user_id, token, status)
       VALUES (?, ?, ?, ?, 'pending')`
    )
    .bind(wsId, email, user.id, inviteToken)
    .run()

  const subject = `${user.display_name} invited you to ${wsName} on Sayin`
  const textBody = `${user.display_name} (${user.email}) has invited you to join "${wsName}" on Sayin.\nRegister & join here: ${registerLink}`
  const htmlBody = `
    <div style="font-family:sans-serif;line-height:1.6;">
      <p><strong>${user.display_name}</strong> (<code>${user.email}</code>) has invited you to join <strong>${wsName}</strong> on <strong>Sayin</strong>.</p>
      <p>Click the link below to open Sayin, register your account, and join the shared workspace:</p>
      <p><a href="${registerLink}">${registerLink}</a></p>
    </div>
  `

  if (c.env.APPS_SCRIPT_MAIL_URL && c.env.APPS_SCRIPT_MAIL_SECRET) {
    const relayRes = await fetch(c.env.APPS_SCRIPT_MAIL_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        secret: c.env.APPS_SCRIPT_MAIL_SECRET || '',
        to: email,
        subject,
        html: htmlBody,
        text: textBody,
      }),
    })
    const relayData = await relayRes.json().catch(() => ({ ok: false })) as { ok?: boolean; error?: string }
    if (!relayRes.ok || !relayData.ok) {
      return c.json({ error: `Invite email failed: ${relayData.error || relayRes.status}` }, 502)
    }
    return c.json({ success: true, sent: true, invite_link: registerLink }, 201)
  }

  return c.json({ success: true, sent: false, invite_link: registerLink }, 201)
})

async function getSettingsForSharedWs(db: D1Database, wsId: string, user: AuthUser) {
  await db
    .prepare(
      `INSERT OR IGNORE INTO workspace_settings (workspace_id, user_id, workspace_name, currency, members_json, payment_methods_json)
       VALUES (?, ?, ?, 'MMK', ?, ?)`
    )
    .bind(wsId, user.id, wsId, JSON.stringify([user.display_name]), JSON.stringify(DEFAULT_PAYMENT_METHODS))
    .run()

  const row = await db
    .prepare('SELECT * FROM workspace_settings WHERE workspace_id = ?')
    .bind(wsId)
    .first<{
      workspace_id: string
      workspace_name: string
      currency: string
      members_json: string
      payment_methods_json: string
      updated_at: string
    }>()

  return {
    workspace_id: row?.workspace_id || wsId,
    workspace_name: row?.workspace_name || wsId,
    currency: row?.currency || 'MMK',
    members: row?.members_json ? JSON.parse(row.members_json) : [user.display_name],
    payment_methods: row?.payment_methods_json ? JSON.parse(row.payment_methods_json) : DEFAULT_PAYMENT_METHODS,
    updated_at: row?.updated_at || null,
  }
}

app.get('/api/workspaces/:wsId/settings', async (c) => {
  const user = c.get('user')
  const wsId = c.req.param('wsId')
  if (!(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)
  const data = await getSettingsForSharedWs(c.env.family_expense_portal_db, wsId, user)
  return c.json({ data })
})

app.patch('/api/workspaces/:wsId/settings', async (c) => {
  const user = c.get('user')
  const wsId = c.req.param('wsId')
  if (!(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)

  const current = await getSettingsForSharedWs(c.env.family_expense_portal_db, wsId, user)
  const body = await c.req.json().catch(() => ({}))
  const workspaceName = typeof body.workspace_name === 'string' && body.workspace_name.trim() ? body.workspace_name.trim() : current.workspace_name
  const currency = typeof body.currency === 'string' && body.currency.trim() ? body.currency.trim().toUpperCase() : current.currency
  const members = Array.isArray(body.members) ? body.members.map((m: unknown) => String(m).trim()).filter(Boolean) : current.members
  const paymentMethods = Array.isArray(body.payment_methods) ? body.payment_methods.map((p: unknown) => String(p).trim()).filter(Boolean) : current.payment_methods

  await c.env.family_expense_portal_db
    .prepare(
      `UPDATE workspace_settings
       SET workspace_name = ?, currency = ?, members_json = ?, payment_methods_json = ?, updated_at = datetime('now')
       WHERE workspace_id = ?
         AND (workspace_name IS NOT ? OR currency IS NOT ? OR members_json IS NOT ? OR payment_methods_json IS NOT ?)`
    )
    .bind(workspaceName, currency, JSON.stringify(members), JSON.stringify(paymentMethods), wsId,
      workspaceName, currency, JSON.stringify(members), JSON.stringify(paymentMethods))
    .run()

  const updated = await getSettingsForSharedWs(c.env.family_expense_portal_db, wsId, user)
  return c.json({ success: true, data: updated })
})

app.get('/api/workspaces/:wsId/pool-ledger', async (c) => {
  const user = c.get('user')
  const wsId = String(c.req.param('wsId') || '').trim()
  const month = String(c.req.query('month') || '').trim()
  if (!wsId || !/^\d{4}-\d{2}$/.test(month)) return c.json({ error: 'Valid workspace and month are required' }, 400)
  if (!(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)
  await ensureBudgetPoolSchema(c.env.family_expense_portal_db)
  const row = await c.env.family_expense_portal_db
    .prepare('SELECT ledger_json, revision, updated_by, updated_at FROM budget_pool_ledgers WHERE workspace_id = ? AND tx_month = ?')
    .bind(wsId, month)
    .first<{ ledger_json: string; revision: number; updated_by: number | null; updated_at: string }>()
  let ledger: { rollovers: Record<string, number>; adjustments: any[] } = { rollovers: {}, adjustments: [] }
  if (row?.ledger_json) {
    try {
      const parsed = JSON.parse(row.ledger_json)
      ledger = {
        rollovers: parsed?.rollovers && typeof parsed.rollovers === 'object' && !Array.isArray(parsed.rollovers) ? parsed.rollovers : {},
        adjustments: Array.isArray(parsed?.adjustments) ? parsed.adjustments : [],
      }
    } catch { /* Return an empty ledger for malformed legacy JSON. */ }
  }
  return c.json({ data: { workspace_id: wsId, month, ledger, revision: Number(row?.revision || 0), updated_by: row?.updated_by || null, updated_at: row?.updated_at || null } })
})

app.put('/api/workspaces/:wsId/pool-ledger', async (c) => {
  const user = c.get('user')
  const wsId = String(c.req.param('wsId') || '').trim()
  if (!wsId || !(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)
  await ensureBudgetPoolSchema(c.env.family_expense_portal_db)
  const body = await c.req.json().catch(() => ({}))
  const month = String(body.month || '').trim()
  const expectedRevision = Number(body.expected_revision)
  const rawLedger = body.ledger || body
  if (!/^\d{4}-\d{2}$/.test(month) || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
    return c.json({ error: 'Valid month and expected_revision are required' }, 400)
  }
  const rollovers = rawLedger?.rollovers && typeof rawLedger.rollovers === 'object' && !Array.isArray(rawLedger.rollovers) ? rawLedger.rollovers : {}
  const adjustments = Array.isArray(rawLedger?.adjustments) ? rawLedger.adjustments : []
  const ledgerJson = JSON.stringify({ rollovers, adjustments })
  if (ledgerJson.length > 200_000) return c.json({ error: 'Pool ledger is too large' }, 413)

  const db = c.env.family_expense_portal_db
  const result = await db.prepare(`
    INSERT INTO budget_pool_ledgers (workspace_id, tx_month, ledger_json, revision, updated_by, updated_at)
    VALUES (?, ?, ?, 1, ?, datetime('now'))
    ON CONFLICT(workspace_id, tx_month) DO UPDATE SET
      ledger_json = excluded.ledger_json,
      revision = budget_pool_ledgers.revision + 1,
      updated_by = excluded.updated_by,
      updated_at = datetime('now')
    WHERE budget_pool_ledgers.revision = ?
  `).bind(wsId, month, ledgerJson, user.id, expectedRevision).run()

  const row = await db.prepare('SELECT ledger_json, revision, updated_by, updated_at FROM budget_pool_ledgers WHERE workspace_id = ? AND tx_month = ?')
    .bind(wsId, month).first<{ ledger_json: string; revision: number; updated_by: number | null; updated_at: string }>()
  const currentLedger = (() => { try { return JSON.parse(row?.ledger_json || '{}') } catch { return {} } })()
  const data = { workspace_id: wsId, month, ledger: { rollovers: currentLedger.rollovers || {}, adjustments: Array.isArray(currentLedger.adjustments) ? currentLedger.adjustments : [] }, revision: Number(row?.revision || 0), updated_by: row?.updated_by || null, updated_at: row?.updated_at || null }
  if (Number(result.meta.changes || 0) === 0) return c.json({ error: 'A newer shared ledger exists. Reload it before saving your changes.', code: 'LEDGER_REVISION_CONFLICT', data }, 409)
  return c.json({ success: true, data })
})

// Budget Pools Endpoints
app.get('/api/workspaces/:wsId/cash-reserve', async (c) => {
  const user = c.get('user')
  const wsId = String(c.req.param('wsId') || '').trim()
  const month = String(c.req.query('month') || '').trim()
  if (!wsId || !/^\d{4}-\d{2}$/.test(month)) return c.json({ error: 'Valid workspace and month are required' }, 400)
  if (!(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)
  await ensureBudgetPoolSchema(c.env.family_expense_portal_db)
  const row = await c.env.family_expense_portal_db
    .prepare('SELECT workspace_id, tx_month, currency, saving_transfer, saving_withdrawal, carry_forward, updated_at FROM cash_reserve_plans WHERE workspace_id = ? AND tx_month = ?')
    .bind(wsId, month).first()
  const openingCarryRow = await c.env.family_expense_portal_db
    .prepare('SELECT COALESCE(carry_forward, 0) AS opening_carry_forward FROM cash_reserve_plans WHERE workspace_id = ? AND tx_month = ?')
    .bind(wsId, previousMonthString(month)).first<{ opening_carry_forward: number }>()
  const reserveRow = await c.env.family_expense_portal_db
    .prepare(`SELECT COALESCE(SUM(saving_transfer - saving_withdrawal), 0) AS reserve_balance
              FROM cash_reserve_plans WHERE workspace_id = ? AND tx_month <= ? AND currency = COALESCE((SELECT currency FROM workspace_settings WHERE workspace_id = ?), 'MMK')`)
    .bind(wsId, month, wsId).first<{ reserve_balance: number }>()
  const openingReserveRow = await c.env.family_expense_portal_db
    .prepare(`SELECT COALESCE(SUM(saving_transfer - saving_withdrawal), 0) AS opening_reserve_balance
              FROM cash_reserve_plans WHERE workspace_id = ? AND tx_month < ? AND currency = COALESCE((SELECT currency FROM workspace_settings WHERE workspace_id = ?), 'MMK')`)
    .bind(wsId, month, wsId).first<{ opening_reserve_balance: number }>()
  return c.json({ data: { ...(row || { workspace_id: wsId, tx_month: month, currency: 'MMK', saving_transfer: 0, saving_withdrawal: 0, carry_forward: 0 }), opening_carry_forward: Math.max(0, Number(openingCarryRow?.opening_carry_forward || 0)), reserve_balance: Math.max(0, Number(reserveRow?.reserve_balance || 0)), opening_reserve_balance: Math.max(0, Number(openingReserveRow?.opening_reserve_balance || 0)) } })
})

app.put('/api/workspaces/:wsId/cash-reserve', async (c) => {
  const user = c.get('user')
  const wsId = String(c.req.param('wsId') || '').trim()
  if (!wsId || !(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)
  await ensureBudgetPoolSchema(c.env.family_expense_portal_db)
  const body = await c.req.json().catch(() => ({}))
  const month = String(body.month || '').trim()
  const currency = String(body.currency || 'MMK').trim().toUpperCase() || 'MMK'
  const savingTransfer = Math.max(0, Number(body.saving_transfer || 0))
  const savingWithdrawal = Math.max(0, Number(body.saving_withdrawal || 0))
  const carryForward = Math.max(0, Number(body.carry_forward || 0))
  if (!/^\d{4}-\d{2}$/.test(month) || !Number.isFinite(savingTransfer) || !Number.isFinite(savingWithdrawal) || !Number.isFinite(carryForward)) return c.json({ error: 'Valid month and amounts are required' }, 400)
  if (savingWithdrawal > 0) {
    const budgetLock = await getMonthBudgetLock(c.env.family_expense_portal_db, wsId, month)
    if (budgetLock.locked) return c.json({ error: `Close ${budgetLock.previousMonth} before using Saving Reserve for ${month}.`, code: 'PREVIOUS_MONTH_NOT_CLOSED', previous_month: budgetLock.previousMonth }, 409)
  }

  const previousPlan = await c.env.family_expense_portal_db
    .prepare('SELECT saving_transfer, saving_withdrawal FROM cash_reserve_plans WHERE workspace_id = ? AND tx_month = ?')
    .bind(wsId, month)
    .first<{ saving_transfer: number; saving_withdrawal: number }>()
  const openingReserveRow = await c.env.family_expense_portal_db
    .prepare(`SELECT COALESCE(SUM(saving_transfer - saving_withdrawal), 0) AS opening_reserve_balance
              FROM cash_reserve_plans WHERE workspace_id = ? AND tx_month < ? AND currency = ?`)
    .bind(wsId, month, currency)
    .first<{ opening_reserve_balance: number }>()
  const openingReserveBalance = Math.max(0, Number(openingReserveRow?.opening_reserve_balance || 0))
  const previousWithdrawal = Math.max(0, Number(previousPlan?.saving_withdrawal || 0))
  // A Pool gap may use prior-month actual reserve only. The current month's
  // planned Saving deposit must never fund its own Pool allocation.
  const maxWithdrawal = openingReserveBalance + previousWithdrawal
  if (savingWithdrawal > maxWithdrawal + 0.000001) {
    return c.json({ error: `Saving Reserve withdrawal cannot exceed available balance (${maxWithdrawal}).`, code: 'SAVING_RESERVE_LIMIT', max_withdrawal: maxWithdrawal }, 400)
  }

  await c.env.family_expense_portal_db.prepare(`
    INSERT INTO cash_reserve_plans (workspace_id, tx_month, currency, saving_transfer, saving_withdrawal, carry_forward, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(workspace_id, tx_month) DO UPDATE SET currency = excluded.currency, saving_transfer = excluded.saving_transfer, saving_withdrawal = excluded.saving_withdrawal, carry_forward = excluded.carry_forward, updated_at = datetime('now')
    WHERE cash_reserve_plans.currency IS NOT excluded.currency
       OR cash_reserve_plans.saving_transfer IS NOT excluded.saving_transfer
       OR cash_reserve_plans.saving_withdrawal IS NOT excluded.saving_withdrawal
       OR cash_reserve_plans.carry_forward IS NOT excluded.carry_forward
  `).bind(wsId, month, currency, savingTransfer, savingWithdrawal, carryForward).run()

  // Keep the reserve movement visible in the normal Transactions and Saving totals.
  // The marker makes repeated Save operations update one row instead of creating duplicates.
  const reserveNote = '[Sayin Cash Reserve] Surplus moved to Saving Reserve'
  const reserveTx = await c.env.family_expense_portal_db
    .prepare(`SELECT id FROM transactions WHERE workspace_id = ? AND tx_month = ? AND entry_type = 'Saving' AND category = 'Saving Reserve' AND notes = ? LIMIT 1`)
    .bind(wsId, month, reserveNote).first<{ id: number }>()
  if (savingTransfer > 0) {
    if (reserveTx) {
      await c.env.family_expense_portal_db.prepare(`
        UPDATE transactions SET tx_date = ?, member_name = ?, amount_mmk = ?, currency = ?
        WHERE id = ? AND workspace_id = ?
          AND (tx_date IS NOT ? OR member_name IS NOT ? OR amount_mmk IS NOT ? OR currency IS NOT ?)
      `).bind(`${month}-01`, user.display_name, savingTransfer, currency, reserveTx.id, wsId, `${month}-01`, user.display_name, savingTransfer, currency).run()
    } else {
      await c.env.family_expense_portal_db.prepare(`
        INSERT INTO transactions (workspace_id, user_id, tx_date, member_name, entry_type, category, amount_mmk, currency, payment_method, notes, pool_id)
        VALUES (?, ?, ?, ?, 'Saving', 'Saving Reserve', ?, ?, 'Internal Transfer', ?, NULL)
      `).bind(wsId, user.id, `${month}-01`, user.display_name, savingTransfer, currency, reserveNote).run()
    }
  } else if (reserveTx) {
    await c.env.family_expense_portal_db.prepare('DELETE FROM transactions WHERE id = ? AND workspace_id = ?').bind(reserveTx.id, wsId).run()
  }

  const updatedReserveRow = await c.env.family_expense_portal_db
    .prepare(`SELECT COALESCE(SUM(saving_transfer - saving_withdrawal), 0) AS reserve_balance
              FROM cash_reserve_plans WHERE workspace_id = ? AND tx_month <= ? AND currency = ?`)
    .bind(wsId, month, currency)
    .first<{ reserve_balance: number }>()
  const updatedOpeningReserveRow = await c.env.family_expense_portal_db
    .prepare(`SELECT COALESCE(SUM(saving_transfer - saving_withdrawal), 0) AS opening_reserve_balance
              FROM cash_reserve_plans WHERE workspace_id = ? AND tx_month < ? AND currency = ?`)
    .bind(wsId, month, currency)
    .first<{ opening_reserve_balance: number }>()
  return c.json({ success: true, data: { workspace_id: wsId, tx_month: month, currency, saving_transfer: savingTransfer, saving_withdrawal: savingWithdrawal, carry_forward: carryForward, reserve_balance: Math.max(0, Number(updatedReserveRow?.reserve_balance || 0)), opening_reserve_balance: Math.max(0, Number(updatedOpeningReserveRow?.opening_reserve_balance || 0)), saving_transaction_id: reserveTx?.id || null } })
})

app.get('/api/workspaces/:wsId/month-close', async (c) => {
  const user = c.get('user')
  const wsId = String(c.req.param('wsId') || '').trim()
  const month = String(c.req.query('month') || '').trim()
  if (!wsId || !/^\d{4}-\d{2}$/.test(month)) return c.json({ error: 'Valid workspace and month are required' }, 400)
  if (!(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)
  await ensureBudgetPoolSchema(c.env.family_expense_portal_db)
  const snapshot = await getMonthCloseSnapshot(c.env.family_expense_portal_db, wsId, month)
  const budgetLock = await getMonthBudgetLock(c.env.family_expense_portal_db, wsId, month)
  const closing = await c.env.family_expense_portal_db
    .prepare('SELECT * FROM month_closings WHERE workspace_id = ? AND tx_month = ?')
    .bind(wsId, month).first()
  return c.json({ data: { month, closed: Boolean(closing), closing: closing || null, previous_month: budgetLock.previousMonth, previous_month_closed: !budgetLock.locked, snapshot } })
})

app.post('/api/workspaces/:wsId/month-close', async (c) => {
  const user = c.get('user')
  const wsId = String(c.req.param('wsId') || '').trim()
  if (!wsId || !(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)
  await ensureBudgetPoolSchema(c.env.family_expense_portal_db)
  const body = await c.req.json().catch(() => ({}))
  const month = String(body.month || '').trim()
  if (!/^\d{4}-\d{2}$/.test(month)) return c.json({ error: 'Valid month is required' }, 400)
  const db = c.env.family_expense_portal_db
  const existing = await db.prepare('SELECT * FROM month_closings WHERE workspace_id = ? AND tx_month = ?').bind(wsId, month).first()
  if (existing) {
    const snapshot = await getMonthCloseSnapshot(db, wsId, month)
    return c.json({ success: true, already_closed: true, data: { month, snapshot, closing: existing } })
  }
  const snapshot = await getMonthCloseSnapshot(db, wsId, month)
  if (snapshot.splitRemaining > 0.000001) {
    return c.json({ error: `Surplus split is incomplete. ${snapshot.splitRemaining} remains unallocated.` }, 400)
  }
  const nextDate = new Date(`${month}-01T00:00:00Z`)
  nextDate.setUTCMonth(nextDate.getUTCMonth() + 1)
  const nextMonth = nextDate.toISOString().slice(0, 7)
  await db.prepare(`INSERT INTO month_closings (workspace_id, tx_month, currency, total_income, approved_reserve_withdrawal, total_pool_allocation, total_pool_spent, pool_balance, next_month_surplus, closed_by)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(wsId, month, snapshot.currency, snapshot.totalIncome, snapshot.approvedReserveWithdrawal, snapshot.totalPoolAllocation, snapshot.totalPoolSpent, snapshot.poolBalance, snapshot.nextMonthSurplus, user.id).run()
  await db.prepare(`INSERT INTO cash_reserve_plans (workspace_id, tx_month, currency, saving_transfer, saving_withdrawal, carry_forward, updated_at)
                    VALUES (?, ?, ?, 0, 0, ?, datetime('now'))
                    ON CONFLICT(workspace_id, tx_month) DO UPDATE SET carry_forward = excluded.carry_forward, updated_at = datetime('now')`)
    .bind(wsId, nextMonth, snapshot.currency, snapshot.nextMonthSurplus).run()
  return c.json({ success: true, already_closed: false, data: { month, next_month: nextMonth, snapshot } })
})

app.delete('/api/workspaces/:wsId/month-close', async (c) => {
  const user = c.get('user')
  const wsId = String(c.req.param('wsId') || '').trim()
  const month = String(c.req.query('month') || '').trim()
  if (!wsId || !/^\d{4}-\d{2}$/.test(month)) return c.json({ error: 'Valid workspace and month are required' }, 400)
  if (!(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)
  await ensureBudgetPoolSchema(c.env.family_expense_portal_db)
  const db = c.env.family_expense_portal_db
  const closing = await db.prepare('SELECT next_month_surplus FROM month_closings WHERE workspace_id = ? AND tx_month = ?').bind(wsId, month).first<{ next_month_surplus: number }>()
  if (!closing) return c.json({ success: true, reopened: false })
  const nextDate = new Date(`${month}-01T00:00:00Z`)
  nextDate.setUTCMonth(nextDate.getUTCMonth() + 1)
  const nextMonth = nextDate.toISOString().slice(0, 7)
  await db.prepare('DELETE FROM month_closings WHERE workspace_id = ? AND tx_month = ?').bind(wsId, month).run()
  await db.prepare('UPDATE cash_reserve_plans SET carry_forward = 0, updated_at = datetime(\'now\') WHERE workspace_id = ? AND tx_month = ? AND carry_forward = ?').bind(wsId, nextMonth, Number(closing.next_month_surplus || 0)).run()
  return c.json({ success: true, reopened: true, month, next_month: nextMonth })
})

app.get('/api/workspaces/:wsId/pools', async (c) => {
  const user = c.get('user')
  const wsId = c.req.param('wsId')
  if (!(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)

  const month = String(c.req.query('month') || new Date().toISOString().slice(0, 7)).trim()
  const pools = await getPoolsWithBalances(c.env.family_expense_portal_db, wsId, user.id, month)
  const previousPools = await getPoolsWithBalances(c.env.family_expense_portal_db, wsId, user.id, previousMonthString(month))
  const previousByName = new Map(previousPools.map((pool: any) => [String(pool.pool_name), pool]))
  const poolsWithSuggestions = pools.map((pool: any) => {
    const previous = previousByName.get(String(pool.pool_name))
    return {
      ...pool,
      previous_month: previousMonthString(month),
      previous_allocated_amount: Number(previous?.available_budget ?? previous?.allocated_amount ?? 0),
      previous_spent_amount: Number(previous?.spent_amount || 0),
      previous_remaining_balance: Number(previous?.remaining_balance || 0),
      suggested_allocation: Math.max(0, Number(previous?.spent_amount || 0))
    }
  })
  const totalDefault = pools.reduce((acc, p) => acc + p.default_amount, 0)
  const totalAllocated = pools.reduce((acc, p) => acc + p.allocated_amount, 0)
  const totalSpent = pools.reduce((acc, p) => acc + p.spent_amount, 0)
  const totalRemaining = pools.reduce((acc, p) => acc + p.remaining_balance, 0)

  return c.json({
    workspace_id: wsId,
    month,
    summary: {
      total_default: totalDefault,
      total_allocated: totalAllocated,
      total_spent: totalSpent,
      total_remaining: totalRemaining,
    },
    data: poolsWithSuggestions,
  })
})

app.get('/api/workspaces/:wsId/reserve-history', async (c) => {
  const user = c.get('user')
  const wsId = String(c.req.param('wsId') || '').trim()
  if (!wsId || !(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)
  await ensureBudgetPoolSchema(c.env.family_expense_portal_db)
  const selectedMonth = String(c.req.query('month') || '').trim()
  const settings = await c.env.family_expense_portal_db.prepare('SELECT currency FROM workspace_settings WHERE workspace_id = ?').bind(wsId).first<{ currency: string }>()
  const currency = String(settings?.currency || 'MMK').toUpperCase()
  const { results } = await c.env.family_expense_portal_db.prepare(`
    SELECT tx_month AS month, currency, saving_transfer, saving_withdrawal, carry_forward
    FROM cash_reserve_plans
    WHERE workspace_id = ? AND currency = ?
    ORDER BY tx_month ASC
  `).bind(wsId, currency).all<any>()
  let runningBalance = 0
  const rows = (results || []).map((row: any) => {
    const deposit = Math.max(0, Number(row.saving_transfer || 0))
    const withdrawal = Math.max(0, Number(row.saving_withdrawal || 0))
    runningBalance = Math.max(0, runningBalance + deposit - withdrawal)
    return {
      month: String(row.month), currency,
      savingTransfer: deposit,
      fundingFromSavingReserve: withdrawal,
      closingReserveBalance: runningBalance,
      carryForwardToNextMonth: Math.max(0, Number(row.carry_forward || 0))
    }
  }).reverse()
  if (/^\d{4}-\d{2}$/.test(selectedMonth) && !rows.some((row) => row.month === selectedMonth)) {
    rows.unshift({ month: selectedMonth, currency, savingTransfer: 0, fundingFromSavingReserve: 0, closingReserveBalance: rows[0]?.closingReserveBalance || 0, carryForwardToNextMonth: 0 })
  }
  return c.json({ workspace_id: wsId, currency, summary: { months: rows.length, totalReserveSaving: rows[0]?.closingReserveBalance || 0 }, data: rows })
})

app.post('/api/workspaces/:wsId/pools', async (c) => {
  const user = c.get('user')
  const wsId = c.req.param('wsId')
  if (!(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)

  await ensureBudgetPoolSchema(c.env.family_expense_portal_db)
  const body = await c.req.json().catch(() => ({}))
  const poolName = String(body.pool_name || '').trim()
  const defaultAmount = Number(body.default_amount ?? 0)
  const colorTag = String(body.color_tag || '#38bdf8').trim() || '#38bdf8'

  if (!poolName || !(defaultAmount >= 0)) {
    return c.json({ error: 'Valid pool_name and default_amount (>= 0) are required' }, 400)
  }

  await c.env.family_expense_portal_db
    .prepare(
      `INSERT INTO budget_pools (workspace_id, user_id, pool_name, default_amount, color_tag, is_active)
       VALUES (?, ?, ?, ?, ?, 1)
       ON CONFLICT(workspace_id, pool_name)
       DO UPDATE SET default_amount = excluded.default_amount, color_tag = excluded.color_tag, is_active = 1`
    )
    .bind(wsId, user.id, poolName, defaultAmount, colorTag)
    .run()

  const row = await c.env.family_expense_portal_db
    .prepare('SELECT * FROM budget_pools WHERE workspace_id = ? AND pool_name = ?')
    .bind(wsId, poolName)
    .first()

  return c.json({ success: true, data: row }, 201)
})

app.patch('/api/workspaces/:wsId/pools/:poolId', async (c) => {
  const user = c.get('user')
  const wsId = c.req.param('wsId')
  const poolId = Number(c.req.param('poolId'))
  if (!(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)
  if (!poolId) return c.json({ error: 'Invalid pool id' }, 400)

  await ensureBudgetPoolSchema(c.env.family_expense_portal_db)
  const existing = await c.env.family_expense_portal_db
    .prepare('SELECT * FROM budget_pools WHERE id = ? AND workspace_id = ?')
    .bind(poolId, wsId)
    .first<any>()
  if (!existing) return c.json({ error: 'Budget pool not found' }, 404)

  const body = await c.req.json().catch(() => ({}))
  const oldDefault = Number(existing.default_amount)
  const poolName = typeof body.pool_name === 'string' && body.pool_name.trim() ? body.pool_name.trim() : existing.pool_name
  const defaultAmount = body.default_amount !== undefined ? Number(body.default_amount) : oldDefault
  const colorTag = typeof body.color_tag === 'string' && body.color_tag.trim() ? body.color_tag.trim() : existing.color_tag
  const isActive = body.is_active !== undefined ? (body.is_active ? 1 : 0) : existing.is_active

  if (!(defaultAmount >= 0)) return c.json({ error: 'default_amount must be >= 0' }, 400)

  const requestedMonth = body.month ? String(body.month).trim() : ''
  const requestedMonthAmount = body.month_allocated_amount !== undefined ? Number(body.month_allocated_amount) : null
  if (requestedMonth && requestedMonthAmount !== null) {
    if (!Number.isFinite(requestedMonthAmount) || requestedMonthAmount < 0) return c.json({ error: 'month_allocated_amount must be >= 0' }, 400)
    const budgetLock = await getMonthBudgetLock(c.env.family_expense_portal_db, wsId, requestedMonth)
    if (budgetLock.locked) return c.json({ error: `Close ${budgetLock.previousMonth} before saving Pool allocations for ${requestedMonth}.`, code: 'PREVIOUS_MONTH_NOT_CLOSED', previous_month: budgetLock.previousMonth }, 409)
    const funding = await getPoolFundingLimit(c.env.family_expense_portal_db, wsId, requestedMonth)
    const currentTotal = await getEffectiveMonthPoolTotal(c.env.family_expense_portal_db, wsId, requestedMonth)
    const currentPoolAmount = await getEffectivePoolMonthAmount(c.env.family_expense_portal_db, wsId, poolId, requestedMonth)
    const projectedTotal = currentTotal - currentPoolAmount + requestedMonthAmount
    if (projectedTotal > funding.total + 0.000001) {
      return c.json({
        error: `Pool allocation exceeds opening available funding (Opening balance ${funding.total} ${funding.currency}; current balance after spent ${funding.netBalance} ${funding.currency}; allocation ${projectedTotal} ${funding.currency}).`,
        code: 'POOL_FUNDING_LIMIT',
        funding,
        projected_total: projectedTotal,
      }, 400)
    }
  }

  try {
    await c.env.family_expense_portal_db
      .prepare(
        `UPDATE budget_pools
         SET pool_name = ?, default_amount = ?, color_tag = ?, is_active = ?
         WHERE id = ? AND workspace_id = ?
           AND (pool_name IS NOT ? OR default_amount IS NOT ? OR color_tag IS NOT ? OR is_active IS NOT ?)`
      )
      .bind(poolName, defaultAmount, colorTag, isActive, poolId, wsId, poolName, defaultAmount, colorTag, isActive)
      .run()
  } catch (err: any) {
    const msg = String(err?.message || '')
    if (msg.includes('UNIQUE constraint failed')) {
      return c.json({ error: 'A pool with that name already exists in this workspace.' }, 409)
    }
    return c.json({ error: msg || 'Failed to update budget pool' }, 500)
  }

  if (body.month && body.month_allocated_amount !== undefined) {
    const month = String(body.month).trim()
    const monthAlloc = Number(body.month_allocated_amount)

    if (month && Number.isFinite(monthAlloc) && monthAlloc >= 0) {
      if (monthAlloc === defaultAmount) {
        await c.env.family_expense_portal_db
          .prepare('DELETE FROM budget_pool_overrides WHERE workspace_id = ? AND pool_id = ? AND tx_month = ?')
          .bind(wsId, poolId, month)
          .run()
      } else if (monthAlloc !== oldDefault || defaultAmount === oldDefault) {
        await c.env.family_expense_portal_db
          .prepare(
            `INSERT INTO budget_pool_overrides (workspace_id, pool_id, tx_month, allocated_amount, updated_at)
             VALUES (?, ?, ?, ?, datetime('now'))
             ON CONFLICT(workspace_id, pool_id, tx_month)
             DO UPDATE SET allocated_amount = excluded.allocated_amount, updated_at = datetime('now')
             WHERE budget_pool_overrides.allocated_amount IS NOT excluded.allocated_amount`
          )
          .bind(wsId, poolId, month, monthAlloc)
          .run()
      }
    }
  }

  const updated = await c.env.family_expense_portal_db
    .prepare('SELECT * FROM budget_pools WHERE id = ? AND workspace_id = ?')
    .bind(poolId, wsId)
    .first()

  return c.json({ success: true, data: updated })
})

app.delete('/api/workspaces/:wsId/pools/:poolId/month-budget', async (c) => {
  const user = c.get('user')
  const wsId = c.req.param('wsId')
  const poolId = Number(c.req.param('poolId'))
  const month = String(c.req.query('month') || '').trim()
  if (!(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)
  if (!poolId || !month) return c.json({ error: 'Valid poolId and month are required' }, 400)

  await ensureBudgetPoolSchema(c.env.family_expense_portal_db)
  const budgetLock = await getMonthBudgetLock(c.env.family_expense_portal_db, wsId, month)
  if (budgetLock.locked) return c.json({ error: `Close ${budgetLock.previousMonth} before changing Pool allocations for ${month}.`, code: 'PREVIOUS_MONTH_NOT_CLOSED', previous_month: budgetLock.previousMonth }, 409)
  await c.env.family_expense_portal_db
    .prepare('DELETE FROM budget_pool_overrides WHERE workspace_id = ? AND pool_id = ? AND tx_month = ?')
    .bind(wsId, poolId, month)
    .run()

  return c.json({ success: true })
})

app.put('/api/workspaces/:wsId/pools/:poolId/month-budget', async (c) => {
  const user = c.get('user')
  const wsId = c.req.param('wsId')
  const poolId = Number(c.req.param('poolId'))
  if (!(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)
  if (!poolId) return c.json({ error: 'Invalid pool id' }, 400)

  await ensureBudgetPoolSchema(c.env.family_expense_portal_db)
  const body = await c.req.json().catch(() => ({}))
  const month = String(body.month || '').trim()
  const allocatedAmount = Number(body.allocated_amount)

  if (!month || !(allocatedAmount >= 0)) {
    return c.json({ error: 'Valid month (YYYY-MM) and allocated_amount (>= 0) are required' }, 400)
  }

  const budgetLock = await getMonthBudgetLock(c.env.family_expense_portal_db, wsId, month)
  if (budgetLock.locked) return c.json({ error: `Close ${budgetLock.previousMonth} before saving Pool allocations for ${month}.`, code: 'PREVIOUS_MONTH_NOT_CLOSED', previous_month: budgetLock.previousMonth }, 409)
  const funding = await getPoolFundingLimit(c.env.family_expense_portal_db, wsId, month)
  const currentTotal = await getEffectiveMonthPoolTotal(c.env.family_expense_portal_db, wsId, month)
  const currentPoolAmount = await getEffectivePoolMonthAmount(c.env.family_expense_portal_db, wsId, poolId, month)
  const projectedTotal = currentTotal - currentPoolAmount + allocatedAmount
  if (projectedTotal > funding.total + 0.000001) {
    return c.json({
      error: `Pool allocation exceeds opening available funding (Opening balance ${funding.total} ${funding.currency}; current balance after spent ${funding.netBalance} ${funding.currency}; allocation ${projectedTotal} ${funding.currency}).`,
      code: 'POOL_FUNDING_LIMIT',
      funding,
      projected_total: projectedTotal,
    }, 400)
  }

  await c.env.family_expense_portal_db
    .prepare(
      `INSERT INTO budget_pool_overrides (workspace_id, pool_id, tx_month, allocated_amount, updated_at)
       VALUES (?, ?, ?, ?, datetime('now'))
       ON CONFLICT(workspace_id, pool_id, tx_month)
       DO UPDATE SET allocated_amount = excluded.allocated_amount, updated_at = datetime('now')
       WHERE budget_pool_overrides.allocated_amount IS NOT excluded.allocated_amount`
    )
    .bind(wsId, poolId, month, allocatedAmount)
    .run()

  return c.json({ success: true, month, allocated_amount: allocatedAmount })
})

app.delete('/api/workspaces/:wsId/pools/:poolId', async (c) => {
  const user = c.get('user')
  const wsId = c.req.param('wsId')
  const poolId = Number(c.req.param('poolId'))
  if (!(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)
  if (!poolId) return c.json({ error: 'Invalid pool id' }, 400)

  await ensureBudgetPoolSchema(c.env.family_expense_portal_db)
  await c.env.family_expense_portal_db
    .prepare('UPDATE budget_pools SET is_active = 0 WHERE id = ? AND workspace_id = ?')
    .bind(poolId, wsId)
    .run()

  return c.json({ success: true, deleted_id: poolId })
})


// Wallets track real-world account balances separately from income, budgets, and pools.
app.get('/api/workspaces/:wsId/wallets', async (c) => {
  const user = c.get('user'), wsId = c.req.param('wsId')
  if (!(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)
  const db = c.env.family_expense_portal_db
  await ensureWalletSchema(db)
  const { results } = await db.prepare(`SELECT a.*,
    (SELECT counted_balance FROM wallet_reconciliations r WHERE r.workspace_id = a.workspace_id AND r.wallet_id = a.id ORDER BY r.id DESC LIMIT 1) AS last_counted_balance,
    (SELECT previous_balance FROM wallet_reconciliations r WHERE r.workspace_id = a.workspace_id AND r.wallet_id = a.id ORDER BY r.id DESC LIMIT 1) AS last_previous_balance,
    (SELECT variance FROM wallet_reconciliations r WHERE r.workspace_id = a.workspace_id AND r.wallet_id = a.id ORDER BY r.id DESC LIMIT 1) AS last_variance,
    (SELECT reconciled_at FROM wallet_reconciliations r WHERE r.workspace_id = a.workspace_id AND r.wallet_id = a.id ORDER BY r.id DESC LIMIT 1) AS last_reconciled_at
    FROM wallet_accounts a WHERE a.workspace_id = ? AND a.is_active = 1 ORDER BY a.account_name COLLATE NOCASE`).bind(wsId).all()
  // Saving does not change wallet balances; report how much of each wallet is earmarked as Saving
  // (deposits - withdrawals), all-time.
  const { results: savingRows } = await db.prepare(`SELECT wallet_id, category, notes, amount_mmk, entry_type
    FROM transactions WHERE workspace_id = ? AND wallet_id IS NOT NULL AND lower(entry_type) = 'saving'`).bind(wsId).all<any>()
  const savingByWallet = new Map<number, number>()
  for (const tx of savingRows || []) {
    savingByWallet.set(Number(tx.wallet_id), (savingByWallet.get(Number(tx.wallet_id)) || 0) + savingEarmarkAmount(tx))
  }
  const data = (results || []).map((w: any) => ({ ...w, saving_held: savingByWallet.get(Number(w.id)) || 0 }))
  return c.json({ data })
})

// Explains where each wallet's balance comes from. Opening balance is not stored as a movement, so it is derived.
app.get('/api/workspaces/:wsId/wallets-breakdown', async (c) => {
  const user = c.get('user'), wsId = c.req.param('wsId')
  const db = c.env.family_expense_portal_db
  if (!(await hasWorkspaceAccess(db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)
  await ensureWalletSchema(db)
  const { results } = await db.prepare(`SELECT a.id AS wallet_id, a.account_name, a.currency, a.actual_balance AS balance,
    COALESCE(SUM(m.amount), 0) AS movements_total,
    COALESCE(SUM(CASE WHEN m.movement_type = 'manual_in' THEN m.amount ELSE 0 END), 0) AS manual_in,
    COALESCE(SUM(CASE WHEN m.movement_type = 'reconciliation' THEN m.amount ELSE 0 END), 0) AS reconciliation,
    COALESCE(SUM(CASE WHEN m.movement_type IN ('transfer_in', 'transfer_out') THEN m.amount ELSE 0 END), 0) AS transfers,
    COALESCE(SUM(CASE WHEN m.movement_type IN ('transaction_in', 'transaction_out', 'transaction_reversal') AND m.description LIKE '%: Saving · %' THEN m.amount ELSE 0 END), 0) AS saving_legacy,
    COALESCE(SUM(CASE WHEN m.movement_type IN ('transaction_in', 'transaction_out', 'transaction_reversal') AND COALESCE(m.description, '') NOT LIKE '%: Saving · %' THEN m.amount ELSE 0 END), 0) AS tx_net
    FROM wallet_accounts a LEFT JOIN wallet_movements m ON m.wallet_id = a.id AND m.workspace_id = a.workspace_id
    WHERE a.workspace_id = ? AND a.is_active = 1 GROUP BY a.id ORDER BY a.account_name COLLATE NOCASE`).bind(wsId).all<any>()
  const data = (results || []).map((r: any) => ({ ...r, opening: Number(r.balance || 0) - Number(r.movements_total || 0) }))
  return c.json({ data })
})

app.post('/api/workspaces/:wsId/wallets', async (c) => {
  const user = c.get('user'), wsId = c.req.param('wsId')
  if (!(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)
  const body = await c.req.json().catch(() => ({}))
  const accountName = String(body.account_name || '').trim()
  const accountType = String(body.account_type || 'Cash').trim()
  const paymentMethod = normalizePaymentMethod(body.payment_method !== undefined ? body.payment_method : accountType)
  const ownerName = String(body.owner_name || '').trim()
  const currency = String(body.currency || 'MMK').trim().toUpperCase()
  const balance = Number(body.actual_balance ?? 0)
  if (!accountName || accountName.length > 80 || !accountType || accountType.length > 40 || !paymentMethod || paymentMethod.length > 40 || ownerName.length > 80 || !/^[A-Z0-9_-]{3,8}$/.test(currency) || !Number.isFinite(balance) || balance < 0)
    return c.json({ error: 'Enter a valid account name, type, currency, and non-negative opening balance.' }, 400)
  const db = c.env.family_expense_portal_db
  await ensureWalletSchema(db)
  try {
    const result = await db.prepare(`INSERT INTO wallet_accounts (workspace_id, account_name, account_type, payment_method, owner_name, currency, actual_balance, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bind(wsId, accountName, accountType, paymentMethod, ownerName, currency, balance, user.id).run()
    const row = await db.prepare('SELECT * FROM wallet_accounts WHERE id = ? AND workspace_id = ?').bind(result.meta.last_row_id, wsId).first()
    return c.json({ success: true, data: row }, 201)
  } catch (err: any) {
    if (String(err?.message || '').includes('UNIQUE')) return c.json({ error: 'An account with that name already exists in this workspace.' }, 409)
    throw err
  }
})

app.patch('/api/workspaces/:wsId/wallets/:walletId', async (c) => {
  const user = c.get('user'), wsId = c.req.param('wsId'), walletId = Number(c.req.param('walletId'))
  const db = c.env.family_expense_portal_db
  if (!(await hasWorkspaceAccess(db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)
  if (!Number.isSafeInteger(walletId) || walletId < 1) return c.json({ error: 'Invalid wallet id' }, 400)
  const body = await c.req.json().catch(() => ({}))
  const accountName = String(body.account_name || '').trim()
  const accountType = String(body.account_type || 'Cash').trim()
  const paymentMethod = normalizePaymentMethod(body.payment_method !== undefined ? body.payment_method : accountType)
  const ownerName = String(body.owner_name || '').trim()
  if (!accountName || accountName.length > 80 || !accountType || accountType.length > 40 || !paymentMethod || paymentMethod.length > 40 || ownerName.length > 80)
    return c.json({ error: 'Enter a valid account name, type, owner, and payment method.' }, 400)
  await ensureWalletSchema(db)
  const existing = await db.prepare('SELECT id FROM wallet_accounts WHERE id = ? AND workspace_id = ? AND is_active = 1').bind(walletId, wsId).first()
  if (!existing) return c.json({ error: 'Wallet account not found' }, 404)
  try {
    await db.prepare(`UPDATE wallet_accounts SET account_name = ?, account_type = ?, payment_method = ?, owner_name = ?, updated_at = datetime('now')
      WHERE id = ? AND workspace_id = ? AND is_active = 1`)
      .bind(accountName, accountType, paymentMethod, ownerName, walletId, wsId).run()
    const row = await db.prepare('SELECT * FROM wallet_accounts WHERE id = ? AND workspace_id = ?').bind(walletId, wsId).first()
    return c.json({ success: true, data: row })
  } catch (err: any) {
    if (String(err?.message || '').includes('UNIQUE')) return c.json({ error: 'An account with that name already exists in this workspace.' }, 409)
    throw err
  }
})
app.delete('/api/workspaces/:wsId/wallets/:walletId', async (c) => {
  const user = c.get('user')
  const wsId = c.req.param('wsId')
  const walletId = Number(c.req.param('walletId'))
  const db = c.env.family_expense_portal_db
  if (!(await hasWorkspaceAccess(db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)
  if (!Number.isSafeInteger(walletId) || walletId < 1) return c.json({ error: 'Invalid wallet id' }, 400)
  await ensureWalletSchema(db)
  const existing = await db
    .prepare('SELECT id FROM wallet_accounts WHERE id = ? AND workspace_id = ? AND is_active = 1')
    .bind(walletId, wsId)
    .first()
  if (!existing) return c.json({ error: 'Wallet account not found' }, 404)
  await db
    .prepare("UPDATE wallet_accounts SET is_active = 0, updated_at = datetime('now') WHERE id = ? AND workspace_id = ? AND is_active = 1")
    .bind(walletId, wsId)
    .run()
  return c.json({ success: true, deleted_id: walletId })
})
app.post('/api/workspaces/:wsId/wallets/:walletId/fund', async (c) => {
  const user = c.get('user'), wsId = c.req.param('wsId'), walletId = Number(c.req.param('walletId'))
  const db = c.env.family_expense_portal_db
  if (!(await hasWorkspaceAccess(db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)
  if (!Number.isSafeInteger(walletId) || walletId < 1) return c.json({ error: 'Invalid wallet id' }, 400)
  const body = await c.req.json().catch(() => ({}))
  const amount = Number(body.amount)
  const notes = body.notes === undefined || body.notes === null ? '' : String(body.notes).trim()
  if (!Number.isFinite(amount) || amount <= 0 || notes.length > 500) {
    return c.json({ error: 'Funding amount must be a positive finite number and notes must be at most 500 characters.' }, 400)
  }
  await ensureWalletSchema(db)
  const account = await db.prepare('SELECT id, currency FROM wallet_accounts WHERE id = ? AND workspace_id = ? AND is_active = 1')
    .bind(walletId, wsId).first<{ id: number; currency: string }>()
  if (!account) return c.json({ error: 'Wallet account not found' }, 404)
  const currency = String(account.currency || 'MMK').toUpperCase()
  const description = notes || 'Manual wallet funding'
  await db.batch([
    db.prepare(`UPDATE wallet_accounts SET actual_balance = actual_balance + ?, updated_at = datetime('now')
      WHERE id = ? AND workspace_id = ? AND is_active = 1`).bind(amount, walletId, wsId),
    db.prepare(`INSERT INTO wallet_movements (workspace_id, wallet_id, movement_type, amount, currency, description, created_by)
      VALUES (?, ?, 'manual_in', ?, ?, ?, ?)`).bind(wsId, walletId, amount, currency, description, user.id),
  ])
  const updated = await db.prepare('SELECT * FROM wallet_accounts WHERE id = ? AND workspace_id = ?').bind(walletId, wsId).first()
  return c.json({ success: true, data: updated, amount, currency, movement_type: 'manual_in' })
})

app.post('/api/workspaces/:wsId/wallets/transfer', async (c) => {
  const user = c.get('user'), wsId = c.req.param('wsId'), db = c.env.family_expense_portal_db
  if (!(await hasWorkspaceAccess(db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)
  const body = await c.req.json().catch(() => ({}))
  const fromId = Number(body.from_wallet_id), toId = Number(body.to_wallet_id), amount = Number(body.amount)
  const notes = String(body.notes || '').trim()
  if (notes.length > 500) return c.json({ error: 'Notes must be at most 500 characters.' }, 400)
  if (!Number.isSafeInteger(fromId) || !Number.isSafeInteger(toId) || fromId < 1 || toId < 1 || fromId === toId || !Number.isFinite(amount) || amount <= 0)
    return c.json({ error: 'Choose two different accounts and a positive transfer amount.' }, 400)
  await ensureWalletSchema(db)
  const accounts = await db.prepare(`SELECT id, currency, actual_balance FROM wallet_accounts WHERE workspace_id = ? AND is_active = 1 AND id IN (?, ?)`)
    .bind(wsId, fromId, toId).all<any>()
  const from = (accounts.results || []).find((x: any) => Number(x.id) === fromId), to = (accounts.results || []).find((x: any) => Number(x.id) === toId)
  if (!from || !to) return c.json({ error: 'Wallet account not found.' }, 404)
  if (String(from.currency).toUpperCase() !== String(to.currency).toUpperCase()) return c.json({ error: 'Transfers require matching currencies.' }, 400)
  if (Number(from.actual_balance) + 0.000001 < amount) return c.json({ error: 'Transfer exceeds the source account balance.' }, 400)
  const group = crypto.randomUUID(), currency = String(from.currency).toUpperCase(), description = notes || 'Wallet-to-wallet transfer'
  const transferResults = await db.batch([
    db.prepare(`UPDATE wallet_accounts SET actual_balance = actual_balance - ?, updated_at = datetime('now')
      WHERE id = ? AND workspace_id = ? AND is_active = 1 AND actual_balance + 0.000001 >= ?`).bind(amount, fromId, wsId, amount),
    db.prepare(`INSERT INTO wallet_movements (workspace_id, wallet_id, movement_type, amount, currency, description, transfer_group, created_by)
      SELECT ?, ?, 'transfer_out', ?, ?, ?, ?, ? WHERE changes() > 0`)
      .bind(wsId, fromId, -amount, currency, description, group, user.id),
    db.prepare(`UPDATE wallet_accounts SET actual_balance = actual_balance + ?, updated_at = datetime('now')
      WHERE id = ? AND workspace_id = ? AND is_active = 1
        AND EXISTS (SELECT 1 FROM wallet_movements WHERE workspace_id = ? AND transfer_group = ? AND wallet_id = ?)`)
      .bind(amount, toId, wsId, wsId, group, fromId),
    db.prepare(`INSERT INTO wallet_movements (workspace_id, wallet_id, movement_type, amount, currency, description, transfer_group, created_by)
      SELECT ?, ?, 'transfer_in', ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM wallet_movements WHERE workspace_id = ? AND transfer_group = ? AND wallet_id = ?)`)
      .bind(wsId, toId, amount, currency, description, group, user.id, wsId, group, fromId),
  ])
  if (Number(transferResults[1]?.meta?.changes || 0) < 1) return c.json({ error: 'Transfer exceeds the source account balance.' }, 400)
  return c.json({ success: true, transfer_group: group, amount, currency })
})

app.post('/api/workspaces/:wsId/wallets/:walletId/reconcile', async (c) => {
  const user = c.get('user'), wsId = c.req.param('wsId'), walletId = Number(c.req.param('walletId'))
  if (!(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)
  if (!Number.isSafeInteger(walletId) || walletId < 1) return c.json({ error: 'Invalid wallet id' }, 400)
  const body = await c.req.json().catch(() => ({})), counted = Number(body.counted_balance), notes = String(body.notes || '').trim().slice(0, 500)
  if (!Number.isFinite(counted) || counted < 0) return c.json({ error: 'Counted balance must be a non-negative number.' }, 400)
  const db = c.env.family_expense_portal_db
  await ensureWalletSchema(db)
  const account = await db.prepare('SELECT actual_balance FROM wallet_accounts WHERE id = ? AND workspace_id = ? AND is_active = 1').bind(walletId, wsId).first<{ actual_balance: number }>()
  if (!account) return c.json({ error: 'Wallet account not found' }, 404)
  const previous = Number(account.actual_balance || 0), variance = counted - previous
  await db.batch([
    db.prepare(`INSERT INTO wallet_reconciliations (workspace_id, wallet_id, previous_balance, counted_balance, variance, notes, reconciled_by) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .bind(wsId, walletId, previous, counted, variance, notes || null, user.id),
    db.prepare(`UPDATE wallet_accounts SET actual_balance = ?, updated_at = datetime('now') WHERE id = ? AND workspace_id = ?`)
      .bind(counted, walletId, wsId),
    db.prepare(`INSERT INTO wallet_movements (workspace_id, wallet_id, movement_type, amount, currency, description, created_by)
      SELECT ?, ?, 'reconciliation', ?, currency, ?, ? FROM wallet_accounts WHERE id = ? AND workspace_id = ?`)
      .bind(wsId, walletId, variance, notes || 'Manual balance reconciliation', user.id, walletId, wsId)
  ])
  return c.json({ success: true, previous_balance: previous, counted_balance: counted, variance })
})

app.get('/api/workspaces/:wsId/wallets/:walletId/movements', async (c) => {
  const user = c.get('user'), wsId = c.req.param('wsId'), walletId = Number(c.req.param('walletId'))
  if (!(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)
  if (!Number.isSafeInteger(walletId) || walletId < 1) return c.json({ error: 'Invalid wallet id' }, 400)
  const db = c.env.family_expense_portal_db
  await ensureWalletSchema(db)
  const { results } = await db.prepare(`SELECT m.*, COALESCE(t.tx_date, m.created_at) AS activity_date,
    COALESCE(NULLIF(m.description, ''), t.entry_type || ': ' || t.category, m.movement_type) AS activity_description,
    u.display_name AS created_by_name FROM wallet_movements m
    LEFT JOIN transactions t ON t.id = m.transaction_id AND t.workspace_id = m.workspace_id
    LEFT JOIN users u ON u.id = m.created_by
    WHERE m.workspace_id = ? AND m.wallet_id = ? ORDER BY m.id DESC LIMIT 50`).bind(wsId, walletId).all()
  return c.json({ data: results || [] })
})

app.get('/api/workspaces/:wsId/wallets/:walletId/reconciliations', async (c) => {
  const user = c.get('user'), wsId = c.req.param('wsId'), walletId = Number(c.req.param('walletId'))
  if (!(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)
  const db = c.env.family_expense_portal_db
  await ensureWalletSchema(db)
  const { results } = await db.prepare(`SELECT r.*, u.display_name AS reconciled_by_name FROM wallet_reconciliations r
    LEFT JOIN users u ON u.id = r.reconciled_by WHERE r.workspace_id = ? AND r.wallet_id = ? ORDER BY r.id DESC LIMIT 30`).bind(wsId, walletId).all()
  return c.json({ data: results || [] })
})

app.get('/api/workspaces/:wsId/categories', async (c) => {
  const user = c.get('user')
  const wsId = c.req.param('wsId')
  if (!(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)

  await ensureBudgetPoolSchema(c.env.family_expense_portal_db)
  await c.env.family_expense_portal_db.prepare(`
    INSERT OR IGNORE INTO categories (workspace_id, user_id, name, entry_type, is_active)
    VALUES (?, ?, 'Saving Withdrawal', 'Saving', 1)
  `).bind(wsId, user.id).run()
  await c.env.family_expense_portal_db.prepare(`
    INSERT OR IGNORE INTO categories (workspace_id, user_id, name, entry_type, is_active)
    VALUES (?, ?, 'Carry to Next Month', 'Expense', 1)
  `).bind(wsId, user.id).run()
  await c.env.family_expense_portal_db.prepare(`
    INSERT OR IGNORE INTO categories (workspace_id, user_id, name, entry_type, is_active)
    VALUES (?, ?, 'Carry from Previous Month', 'Income', 1)
  `).bind(wsId, user.id).run()
  const entryType = c.req.query('entry_type')
  const includeInactive = c.req.query('include_inactive') === '1'

  let query = `
    SELECT
      c.id,
      c.workspace_id,
      c.user_id,
      c.name,
      c.entry_type,
      c.is_active,
      c.created_at,
      CASE WHEN p.id IS NOT NULL THEN c.default_pool_id ELSE NULL END AS default_pool_id,
      p.pool_name AS default_pool_name,
      p.color_tag AS default_pool_color
    FROM categories c
    LEFT JOIN budget_pools p
      ON p.id = c.default_pool_id
      AND p.workspace_id = c.workspace_id
      AND p.is_active = 1
    WHERE c.workspace_id = ?
  `
  const params: string[] = [wsId]
  if (!includeInactive) query += ' AND c.is_active = 1'
  if (entryType) {
    query += ' AND c.entry_type = ?'
    params.push(entryType)
  }
  query += ' ORDER BY c.entry_type ASC, c.name ASC'

  const { results } = await c.env.family_expense_portal_db.prepare(query).bind(...params).all()
  return c.json({ data: results })
})

app.post('/api/workspaces/:wsId/categories', async (c) => {
  const user = c.get('user')
  const wsId = c.req.param('wsId')
  if (!(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)

  await ensureBudgetPoolSchema(c.env.family_expense_portal_db)
  const body = await c.req.json().catch(() => ({}))
  const name = String(body.name || '').trim()
  const entryType = String(body.entry_type || 'Expense').trim()
  if (!name || !['Income', 'Expense', 'Saving'].includes(entryType)) {
    return c.json({ error: 'Valid name and entry_type are required' }, 400)
  }

  const hasPoolField = body.default_pool_id !== undefined
  const defaultPoolId = hasPoolField
    ? await resolveValidDefaultPoolId(c.env.family_expense_portal_db, wsId, body.default_pool_id)
    : null

  await c.env.family_expense_portal_db
    .prepare(
      `INSERT INTO categories (workspace_id, user_id, name, entry_type, is_active, default_pool_id)
       VALUES (?, ?, ?, ?, 1, ?)
       ON CONFLICT(workspace_id, name, entry_type)
       DO UPDATE SET
         is_active = 1,
         default_pool_id = CASE WHEN ? = 1 THEN excluded.default_pool_id ELSE categories.default_pool_id END`
    )
    .bind(wsId, user.id, name, entryType, defaultPoolId, hasPoolField ? 1 : 0)
    .run()

  const row = await c.env.family_expense_portal_db
    .prepare(
      `SELECT c.*, p.pool_name AS default_pool_name, p.color_tag AS default_pool_color
       FROM categories c
       LEFT JOIN budget_pools p
         ON p.id = c.default_pool_id AND p.workspace_id = c.workspace_id AND p.is_active = 1
       WHERE c.workspace_id = ? AND c.name = ? AND c.entry_type = ?`
    )
    .bind(wsId, name, entryType)
    .first()
  return c.json({ success: true, data: row }, 201)
})

app.patch('/api/workspaces/:wsId/categories/:id', async (c) => {
  const user = c.get('user')
  const wsId = c.req.param('wsId')
  const id = Number(c.req.param('id'))
  if (!(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)
  if (!id) return c.json({ error: 'Invalid category id' }, 400)

  await ensureBudgetPoolSchema(c.env.family_expense_portal_db)
  const existing = await c.env.family_expense_portal_db
    .prepare('SELECT * FROM categories WHERE id = ? AND workspace_id = ?')
    .bind(id, wsId)
    .first<{ id: number; name: string; entry_type: string; is_active: number; default_pool_id: number | null }>()
  if (!existing) return c.json({ error: 'Category not found' }, 404)

  const body = await c.req.json().catch(() => ({}))
  const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : existing.name
  const entryType =
    typeof body.entry_type === 'string' && ['Income', 'Expense', 'Saving'].includes(body.entry_type)
      ? body.entry_type
      : existing.entry_type
  const isActive = typeof body.is_active === 'number' ? (body.is_active ? 1 : 0) : existing.is_active
  const defaultPoolId =
    body.default_pool_id !== undefined
      ? await resolveValidDefaultPoolId(c.env.family_expense_portal_db, wsId, body.default_pool_id)
      : existing.default_pool_id
  const syncExistingPool = body.sync_existing_pool !== false

  try {
    await c.env.family_expense_portal_db
      .prepare(
        `UPDATE categories
         SET name = ?, entry_type = ?, is_active = ?, default_pool_id = ?
         WHERE id = ? AND workspace_id = ?`
      )
      .bind(name, entryType, isActive, defaultPoolId, id, wsId)
      .run()
  } catch (err: any) {
    const msg = String(err?.message || '')
    if (msg.includes('UNIQUE constraint failed')) {
      return c.json({ error: 'A category with that name already exists in this workspace.' }, 409)
    }
    return c.json({ error: msg || 'Failed to update category' }, 500)
  }

  // 1) Sync existing transactions' category name when renamed

  if (name !== existing.name) {
    await c.env.family_expense_portal_db
      .prepare(
        `UPDATE transactions
         SET category = ?
         WHERE workspace_id = ? AND entry_type = ? AND category = ?`
      )
      .bind(name, wsId, existing.entry_type, existing.name)
      .run()
  }

  // 2) Sync existing transactions' pool_id when default_pool_id changes
  const oldPoolId = existing.default_pool_id !== null && existing.default_pool_id !== undefined ? Number(existing.default_pool_id) : null
  const newPoolId = defaultPoolId !== null && defaultPoolId !== undefined ? Number(defaultPoolId) : null

  if (syncExistingPool && oldPoolId !== newPoolId) {
    await c.env.family_expense_portal_db
      .prepare(
        `UPDATE transactions
         SET pool_id = ?
         WHERE workspace_id = ? AND entry_type = ? AND category = ?
           AND pool_id IS NOT ?`
      )
      .bind(newPoolId, wsId, entryType, name, newPoolId)
      .run()
  }

  const updated = await c.env.family_expense_portal_db
    .prepare(
      `SELECT c.*, p.pool_name AS default_pool_name, p.color_tag AS default_pool_color
       FROM categories c
       LEFT JOIN budget_pools p
         ON p.id = c.default_pool_id AND p.workspace_id = c.workspace_id AND p.is_active = 1
       WHERE c.id = ? AND c.workspace_id = ?`
    )
    .bind(id, wsId)
    .first()
  return c.json({ success: true, data: updated })
})

app.delete('/api/workspaces/:wsId/categories/:id', async (c) => {
  const user = c.get('user')
  const wsId = c.req.param('wsId')
  const id = Number(c.req.param('id'))
  if (!(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)
  if (!id) return c.json({ error: 'Invalid category id' }, 400)

  await ensureBudgetPoolSchema(c.env.family_expense_portal_db)
  const existing = await c.env.family_expense_portal_db
    .prepare('SELECT id, name, entry_type, is_active FROM categories WHERE id = ? AND workspace_id = ?')
    .bind(id, wsId)
    .first<{ id: number; name: string; entry_type: string; is_active: number }>()
  if (!existing) return c.json({ error: 'Category not found' }, 404)

  // Delete only the category definition. Transactions store the category name
  // as text, so historical transaction rows remain intact.
  await c.env.family_expense_portal_db
    .prepare('DELETE FROM categories WHERE id = ? AND workspace_id = ?')
    .bind(id, wsId)
    .run()

  return c.json({
    success: true,
    deleted_id: id,
    data: { ...existing, deleted: true },
  })
})

app.get('/api/workspaces/:wsId/transactions', async (c) => {
  const user = c.get('user')
  const wsId = c.req.param('wsId')
  if (!(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)

  await ensureBudgetPoolSchema(c.env.family_expense_portal_db)
  //await c.env.family_expense_portal_db.prepare(`UPDATE transactions SET entry_type = 'Income' WHERE workspace_id = ? AND category = 'Carry to Next Month' AND notes LIKE '[Sayin Retro Settlement]%'`).bind(wsId).run()
  //await c.env.family_expense_portal_db.prepare(`UPDATE transactions SET entry_type = 'Expense' WHERE workspace_id = ? AND category = 'Carry from Previous Month' AND notes LIKE '[Sayin Retro Settlement]%'`).bind(wsId).run()
  //await repairRetroSettlementPairs(c.env.family_expense_portal_db, wsId, user.id)
  const month = c.req.query('month')
  let query = `
    SELECT t.*,
           COALESCE(NULLIF(UPPER(t.native_currency), 'MMK'), NULLIF(UPPER(t.currency), ''), 'MMK') AS transaction_currency,
           p.pool_name
    FROM transactions t
    LEFT JOIN budget_pools p ON p.id = t.pool_id
    WHERE t.workspace_id = ?
  `
  const params: string[] = [wsId]
  if (month) { query += ' AND t.tx_month = ?'; params.push(month) }
  query += ' ORDER BY t.tx_date DESC, t.id DESC'

  const { results } = await c.env.family_expense_portal_db.prepare(query).bind(...params).all()
  return c.json({ data: results })
})

function nextMonthString(month: string) {
  const date = new Date(`${month}-01T00:00:00Z`)
  date.setUTCMonth(date.getUTCMonth() + 1)
  return date.toISOString().slice(0, 7)
}
function toMyanmarDateTimeString(date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Yangon',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(date)

  const map: Record<string, string> = {}
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value
  }
  return `${map.year}-${map.month}-${map.day} ${map.hour}:${map.minute}:${map.second}`
}
async function applyRetroactiveReconciliation(
  db: D1Database,
  wsId: string,
  userId: number,
  retroMonth: string,
  currency: string
) {
  if (!/^\d{4}-\d{2}$/.test(retroMonth)) return
  const nextMonth = nextMonthString(retroMonth)
  const cur = String(currency || 'MMK').trim().toUpperCase() || 'MMK'

  const monthTotals = await db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN t.entry_type = 'Income' AND LOWER(TRIM(COALESCE(t.category, ''))) <> 'carry from previous month' THEN t.amount_mmk ELSE 0 END), 0) AS total_income,
         COALESCE(SUM(CASE WHEN t.entry_type = 'Expense' AND LOWER(TRIM(COALESCE(t.category, ''))) NOT IN ('carry to next month', 'carry from previous month') THEN t.amount_mmk ELSE 0 END), 0) AS total_expense,
         COALESCE(SUM(CASE WHEN t.entry_type = 'Saving' THEN CASE WHEN t.category = 'Saving Withdrawal' THEN -t.amount_mmk ELSE t.amount_mmk END ELSE 0 END), 0) AS total_saving,
         COALESCE(SUM(CASE WHEN t.entry_type = 'Income' AND LOWER(TRIM(COALESCE(t.category, ''))) = 'carry from previous month'
           AND COALESCE(t.notes, '') NOT LIKE '[Sayin Retro Settlement]%' THEN t.amount_mmk ELSE 0 END), 0) AS transaction_carry
       FROM transactions t
       WHERE t.workspace_id = ?
         AND t.tx_month = ?
         AND COALESCE(NULLIF(UPPER(t.native_currency), 'MMK'), NULLIF(UPPER(t.currency), ''), 'MMK') = ?`
    )
    .bind(wsId, retroMonth, cur)
    .first<{ total_income: number; total_expense: number; total_saving: number; transaction_carry: number }>()

  const planRow = await db
    .prepare('SELECT saving_transfer, saving_withdrawal, carry_forward FROM cash_reserve_plans WHERE workspace_id = ? AND tx_month = ?')
    .bind(wsId, retroMonth)
    .first<{ saving_transfer: number; saving_withdrawal: number; carry_forward: number }>()

  const inc = Math.max(0, Number(monthTotals?.total_income || 0))
  const exp = Math.max(0, Number(monthTotals?.total_expense || 0))
  const sav = Math.max(0, Number(monthTotals?.total_saving || 0))
  const txCarry = Math.max(0, Number(monthTotals?.transaction_carry || 0))
  const withdrawal = Math.max(0, Number(planRow?.saving_withdrawal || 0))
  const planCarry = Math.max(0, Number(planRow?.carry_forward || 0))

  // Available pool of funds in retroMonth before splitting into Saving Reserve & Carry Forward
  const availablePool = inc + txCarry + withdrawal - exp - sav

  // Manual carry-to-next-month transactions in retroMonth (if any)
  const manualCarryRows = await db
    .prepare(
      `SELECT id, amount_mmk FROM transactions
       WHERE workspace_id = ? AND tx_month = ?
         AND entry_type = 'Expense' AND category = 'Carry to Next Month'
         AND COALESCE(notes, '') NOT LIKE '[Sayin Carry Forward]%'
         AND COALESCE(notes, '') NOT LIKE '[Sayin Retro Settlement]%'
         AND COALESCE(NULLIF(UPPER(native_currency), 'MMK'), NULLIF(UPPER(currency), ''), 'MMK') = ?
       ORDER BY id ASC`
    )
    .bind(wsId, retroMonth, cur)
    .all<{ id: number; amount_mmk: number }>()
  const manualCarryList = manualCarryRows.results || []
  const manualCarrySum = manualCarryList.reduce((acc, r) => acc + Math.max(0, Number(r.amount_mmk || 0)), 0)

  const currentReserveTransfer = Math.max(0, Number(planRow?.saving_transfer || 0))
  const currentCarry = Math.max(manualCarrySum, planCarry)
  const totalAllocatedOut = currentReserveTransfer + currentCarry

  // Carry is the settlement amount produced by the retroactive transaction.
  // It must not be capped by the source month's pre-carry balance; that would
  // make the retro amount disappear partially and cause a second discrepancy
  // when the paired next-month settlement is posted.
  const shortfall = Math.max(0, totalAllocatedOut - availablePool)

  let newReserveTransfer = currentReserveTransfer
  let newCarry = currentCarry

  if (shortfall > 0.000001) {
    // 1. Deduct shortfall from Saving Reserve (စုငွေ) first
    const reserveDeduct = Math.min(newReserveTransfer, shortfall)
    newReserveTransfer = Math.max(0, newReserveTransfer - reserveDeduct)
    // Keep newCarry unchanged. The retro settlement is intentionally carried
    // in full and is deducted only by the paired next-month transaction.
  }

  // Update cash_reserve_plans for retroMonth
  await db
    .prepare(
      `INSERT INTO cash_reserve_plans (workspace_id, tx_month, currency, saving_transfer, saving_withdrawal, carry_forward, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(workspace_id, tx_month) DO UPDATE SET
         currency = excluded.currency,
         saving_transfer = excluded.saving_transfer,
         carry_forward = excluded.carry_forward,
         updated_at = datetime('now')`
    )
    .bind(wsId, retroMonth, cur, newReserveTransfer, withdrawal, newCarry)
    .run()

  // Sync auto-created Saving Reserve transaction for retroMonth
  const reserveNote = '[Sayin Cash Reserve] Surplus moved to Saving Reserve'
  const reserveTx = await db
    .prepare(`SELECT id FROM transactions WHERE workspace_id = ? AND tx_month = ? AND entry_type = 'Saving' AND category = 'Saving Reserve' AND notes = ? LIMIT 1`)
    .bind(wsId, retroMonth, reserveNote)
    .first<{ id: number }>()
  if (newReserveTransfer > 0) {
    if (reserveTx) {
      await db
        .prepare('UPDATE transactions SET amount_mmk = ?, currency = ? WHERE id = ? AND workspace_id = ?')
        .bind(newReserveTransfer, cur, reserveTx.id, wsId)
        .run()
    } else {
      await db
        .prepare(
          `INSERT INTO transactions (workspace_id, user_id, tx_date, member_name, entry_type, category, amount_mmk, currency, payment_method, notes, pool_id)
           VALUES (?, ?, ?, 'System', 'Saving', 'Saving Reserve', ?, ?, 'Internal Transfer', ?, NULL)`
        )
        .bind(wsId, userId, `${retroMonth}-01`, newReserveTransfer, cur, reserveNote)
        .run()
    }
  } else if (reserveTx) {
    await db
      .prepare('DELETE FROM transactions WHERE id = ? AND workspace_id = ?')
      .bind(reserveTx.id, wsId)
      .run()
  }

  // Adjust manual Carry to Next Month transactions if newCarry < manualCarrySum, and sync paired Carry from Previous Month
  if (manualCarryList.length > 0 && newCarry < manualCarrySum - 0.000001) {
    let targetSum = newCarry
    for (const row of manualCarryList) {
      const rowAmt = Math.max(0, Number(row.amount_mmk || 0))
      const keepAmt = Math.min(rowAmt, targetSum)
      targetSum = Math.max(0, targetSum - keepAmt)
      if (keepAmt > 0.000001) {
        await db
          .prepare('UPDATE transactions SET amount_mmk = ? WHERE id = ? AND workspace_id = ?')
          .bind(keepAmt, row.id, wsId)
          .run()
        await syncCarryForwardPair(db, wsId, userId, row.id)
      } else {
        await db
          .prepare('DELETE FROM transactions WHERE notes = ? AND workspace_id = ?')
          .bind(`[Sayin Carry Forward] source_id:${row.id}`, wsId)
          .run()
        await db
          .prepare('DELETE FROM transactions WHERE id = ? AND workspace_id = ?')
          .bind(row.id, wsId)
          .run()
      }
    }
  }

  // Reconcile nextMonth's auto-created Carry from Previous Month transaction so it matches newCarry
  const nextMonthCarryRows = await db
    .prepare(
      `SELECT id, amount_mmk, notes FROM transactions
       WHERE workspace_id = ? AND tx_month = ?
         AND entry_type = 'Income' AND LOWER(TRIM(COALESCE(category, ''))) = 'carry from previous month'
         AND COALESCE(notes, '') NOT LIKE '[Sayin Retro Settlement]%'
         AND COALESCE(NULLIF(UPPER(native_currency), 'MMK'), NULLIF(UPPER(currency), ''), 'MMK') = ?
       ORDER BY id ASC`
    )
    .bind(wsId, nextMonth, cur)
    .all<{ id: number; amount_mmk: number; notes: string | null }>()
  const nextCarryList = nextMonthCarryRows.results || []
  const currentNextCarry = nextCarryList.reduce((acc, r) => acc + Math.max(0, Number(r.amount_mmk || 0)), 0)

  if (currentNextCarry > newCarry + 0.000001) {
    let remainingKeep = newCarry
    for (const nrow of nextCarryList) {
      const amt = Math.max(0, Number(nrow.amount_mmk || 0))
      const keep = Math.min(amt, remainingKeep)
      remainingKeep = Math.max(0, remainingKeep - keep)
      if (keep > 0.000001) {
        await db
          .prepare('UPDATE transactions SET amount_mmk = ? WHERE id = ? AND workspace_id = ?')
          .bind(keep, nrow.id, wsId)
          .run()
      } else {
        await db
          .prepare('DELETE FROM transactions WHERE id = ? AND workspace_id = ?')
          .bind(nrow.id, wsId)
          .run()
      }
    }
  } else if (newCarry > currentNextCarry + 0.000001 && nextCarryList.length === 0 && planCarry > 0) {
    // If planCarry was set in cash_reserve_plans without a manual source tx, keep nextMonth Carry from Previous Month synced
    await db
      .prepare(
        `INSERT INTO transactions (workspace_id, user_id, tx_date, member_name, entry_type, category, amount_mmk, currency, payment_method, notes, pool_id)
         VALUES (?, ?, ?, 'System', 'Income', 'Carry from Previous Month', ?, ?, 'Internal Transfer', ?, NULL)`
      )
      .bind(wsId, userId, `${nextMonth}-01`, newCarry, cur, `[Sayin Carry Forward] from_plan:${retroMonth}`)
      .run()
  }

  // Update month_closings.next_month_surplus if retroMonth was closed
  await db
    .prepare('UPDATE month_closings SET next_month_surplus = ? WHERE workspace_id = ? AND tx_month = ?')
    .bind(newCarry, wsId, retroMonth)
    .run()
}

async function syncCarryForwardPair(db: D1Database, wsId: string, userId: number, sourceId: number) {
  const source = await db.prepare('SELECT * FROM transactions WHERE id = ? AND workspace_id = ?').bind(sourceId, wsId).first<any>()
  const marker = `[Sayin Carry Forward] source_id:${sourceId}`
  const pair = await db.prepare('SELECT id FROM transactions WHERE workspace_id = ? AND notes = ?').bind(wsId, marker).first<{ id: number }>()
  const isSource = source && source.entry_type === 'Expense' && source.category === 'Carry to Next Month' && !String(source.notes || '').startsWith('[Sayin Carry Forward]')
  if (!isSource) {
    if (pair?.id) await db.prepare('DELETE FROM transactions WHERE id = ? AND workspace_id = ?').bind(pair.id, wsId).run()
    return
  }
  const nextMonth = nextMonthString(String(source.tx_month || source.tx_date).slice(0, 7))
  const nextDate = `${nextMonth}-01`
  if (pair?.id) {
    await db.prepare(`UPDATE transactions
      SET tx_date = ?, member_name = ?, entry_type = 'Income', category = 'Carry from Previous Month', amount_mmk = ?, currency = ?, payment_method = 'Internal Transfer', notes = ?, pool_id = NULL
      WHERE id = ? AND workspace_id = ?`).bind(nextDate, source.member_name, source.amount_mmk, source.currency || 'MMK', marker, pair.id, wsId).run()
  } else {
    await db.prepare(`INSERT INTO transactions
      (workspace_id, user_id, tx_date, member_name, entry_type, category, amount_mmk, currency, payment_method, notes, pool_id)
      VALUES (?, ?, ?, ?, 'Income', 'Carry from Previous Month', ?, ?, 'Internal Transfer', ?, NULL)`)
      .bind(wsId, userId, nextDate, source.member_name, source.amount_mmk, source.currency || 'MMK', marker).run()
  }
}

async function syncRetroSettlementPair(
  db: D1Database,
  wsId: string,
  userId: number,
  sourceId: number,
  settlementMonth?: string
) {
  const source = await db.prepare('SELECT * FROM transactions WHERE id = ? AND workspace_id = ?').bind(sourceId, wsId).first<any>()
  const marker = `[Sayin Retro Settlement] source_id:${sourceId}`
  const existingRows = await db
    .prepare('SELECT id, tx_month, category FROM transactions WHERE workspace_id = ? AND notes = ? ORDER BY id ASC')
    .bind(wsId, marker)
    .all<{ id: number; tx_month: string; category: string }>()
  const existing = existingRows.results || []
  const validSource = source
    && source.entry_type === 'Expense'
    && source.category !== 'Carry to Next Month'
    && source.category !== 'Carry from Previous Month'
    && !String(source.notes || '').startsWith('[Sayin ')
  const retroMonth = String(source?.tx_month || source?.tx_date || '').slice(0, 7)
  const targetMonth = String(settlementMonth || '').slice(0, 7)
  const resolvedSettlementMonth = /^\d{4}-\d{2}$/.test(targetMonth)
    ? targetMonth
    : (existing.find((r) => String(r.category || '').toLowerCase() === 'carry from previous month')?.tx_month || '')

  if (!validSource || !/^\d{4}-\d{2}$/.test(retroMonth) || !/^\d{4}-\d{2}$/.test(resolvedSettlementMonth) || resolvedSettlementMonth <= retroMonth) {
    if (existing.length) {
      await db.prepare('DELETE FROM transactions WHERE workspace_id = ? AND notes = ?').bind(wsId, marker).run()
    }
    return
  }

  const amount = Math.max(0, Number(source.amount_mmk || 0))
  const currency = source.currency || 'MMK'
  const memberName = source.member_name || 'System'
  const sourceDate = String(source.tx_date || `${retroMonth}-01`).slice(0, 10)
  const todayDate = new Date().toISOString().slice(0, 10)
  const settlementDate = todayDate.slice(0, 7) === resolvedSettlementMonth ? todayDate : `${resolvedSettlementMonth}-01`
  const sourceRow = existing.find((r) => String(r.category || '').toLowerCase() === 'carry to next month')
  const destinationRow = existing.find((r) => String(r.category || '').toLowerCase() === 'carry from previous month')
  if (sourceRow) {
    await db.prepare(`UPDATE transactions SET tx_date = ?, member_name = ?, entry_type = 'Income', category = 'Carry to Next Month', amount_mmk = ?, currency = ?, payment_method = 'Internal Transfer', pool_id = NULL WHERE id = ? AND workspace_id = ?`)
      .bind(sourceDate, memberName, amount, currency, sourceRow.id, wsId).run()
  } else {
    await db.prepare(`INSERT INTO transactions (workspace_id, user_id, tx_date, member_name, entry_type, category, amount_mmk, currency, payment_method, notes, pool_id) VALUES (?, ?, ?, ?, 'Income', 'Carry to Next Month', ?, ?, 'Internal Transfer', ?, NULL)`)
      .bind(wsId, userId, sourceDate, memberName, amount, currency, marker).run()
  }
  if (destinationRow) {
    await db.prepare(`UPDATE transactions SET tx_date = ?, member_name = ?, entry_type = 'Expense', category = 'Carry from Previous Month', amount_mmk = ?, currency = ?, payment_method = 'Internal Transfer', pool_id = NULL WHERE id = ? AND workspace_id = ?`)
      .bind(settlementDate, memberName, amount, currency, destinationRow.id, wsId).run()
  } else {
    await db.prepare(`INSERT INTO transactions (workspace_id, user_id, tx_date, member_name, entry_type, category, amount_mmk, currency, payment_method, notes, pool_id) VALUES (?, ?, ?, ?, 'Expense', 'Carry from Previous Month', ?, ?, 'Internal Transfer', ?, NULL)`)
      .bind(wsId, userId, settlementDate, memberName, amount, currency, marker).run()
  }
}

async function repairRetroSettlementPairs(db: D1Database, wsId: string, userId: number) {
  const rows = await db
    .prepare(`SELECT DISTINCT notes FROM transactions WHERE workspace_id = ? AND notes LIKE '[Sayin Retro Settlement] source_id:%'`)
    .bind(wsId)
    .all<{ notes: string | null }>()
  for (const row of rows.results || []) {
    const match = String(row.notes || '').match(/^\[Sayin Retro Settlement\] source_id:(\d+)$/)
    if (!match) continue
    const sourceId = Number(match[1])
    await syncRetroSettlementPair(db, wsId, userId, sourceId)
    const source = await db
      .prepare(`SELECT tx_date, tx_month, member_name, amount_mmk, currency FROM transactions WHERE id = ? AND workspace_id = ? AND entry_type = 'Expense' AND LOWER(TRIM(COALESCE(category, ''))) NOT IN ('carry to next month', 'carry from previous month')`)
      .bind(sourceId, wsId)
      .first<{ tx_date: string; tx_month: string; member_name: string; amount_mmk: number; currency: string }>()
    if (!source) continue
    const marker = `[Sayin Retro Settlement] source_id:${sourceId}`
    const destination = await db
      .prepare(`SELECT tx_month, tx_date FROM transactions WHERE workspace_id = ? AND notes = ? AND LOWER(TRIM(COALESCE(category, ''))) = 'carry from previous month' LIMIT 1`)
      .bind(wsId, marker)
      .first<{ tx_month: string; tx_date: string }>()
    if (!destination) continue
    const sourceMonth = String(source.tx_month || source.tx_date || '').slice(0, 7)
    const destinationMonth = String(destination.tx_month || destination.tx_date || '').slice(0, 7)
    if (!/^\d{4}-\d{2}$/.test(sourceMonth) || !/^\d{4}-\d{2}$/.test(destinationMonth) || destinationMonth <= sourceMonth) continue
    await db.prepare(`UPDATE transactions SET entry_type = 'Income', category = 'Carry to Next Month' WHERE workspace_id = ? AND notes = ? AND LOWER(TRIM(COALESCE(category, ''))) = 'carry to next month'`).bind(wsId, marker).run()
    const sourceRow = await db
      .prepare(`SELECT id FROM transactions WHERE workspace_id = ? AND notes = ? AND LOWER(TRIM(COALESCE(category, ''))) = 'carry to next month' LIMIT 1`)
      .bind(wsId, marker)
      .first<{ id: number }>()
    if (!sourceRow) {
      await db.prepare(`INSERT INTO transactions (workspace_id, user_id, tx_date, member_name, entry_type, category, amount_mmk, currency, payment_method, notes, pool_id) VALUES (?, ?, ?, ?, 'Income', 'Carry to Next Month', ?, ?, 'Internal Transfer', ?, NULL)`)
        .bind(wsId, userId, String(source.tx_date || `${sourceMonth}-01`).slice(0, 10), source.member_name || 'System', Math.max(0, Number(source.amount_mmk || 0)), source.currency || 'MMK', marker).run()
    }
  }
}

app.post('/api/workspaces/:wsId/transactions', async (c) => {
  try {
    const user = c.get('user')
    const wsId = c.req.param('wsId')
    if (!(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) {
      return c.json({ error: 'Forbidden' }, 403)
    }

    await ensureBudgetPoolSchema(c.env.family_expense_portal_db)
    await ensureWalletSchema(c.env.family_expense_portal_db)

    const contentType = c.req.header('content-type') || ''
    const isJson = contentType.includes('application/json')
    const body: Record<string, any> = isJson
      ? await c.req.json().catch(() => ({}))
      : await c.req.parseBody().catch(() => ({}))

    const txDate = String(body.tx_date || '').trim()
    const txDatetime = toMyanmarDateTimeString()
    const txMonth = txDate.slice(0, 7)
    const memberName = String(body.member_name || '').trim()
    const entryType = String(body.entry_type || 'Expense').trim()
    const category = String(body.category || '').trim()
    const amountMmk = Number(String(body.amount ?? body.amount_mmk ?? 0).replace(/,/g, ''))
    const wsCurrencyRow = await c.env.family_expense_portal_db
      .prepare('SELECT currency FROM workspace_settings WHERE workspace_id = ?')
      .bind(wsId)
      .first<{ currency: string }>()
    const currency = String(body.currency || wsCurrencyRow?.currency || 'MMK').trim().toUpperCase() || 'MMK'
    const paymentMethod = String(body.payment_method || 'Cash').trim()
    const notes = body.notes ? String(body.notes).trim() : null
    const walletId = await resolveTransactionWallet(c.env.family_expense_portal_db, wsId, body, {
      member_name: memberName, entry_type: entryType, category, amount_mmk: amountMmk,
      currency, payment_method: paymentMethod, notes,
    })
    const requestedRetroMonth = String(body.retro_settlement_month || '').trim().slice(0, 7)
    const todayMonth = new Date().toISOString().slice(0, 7)
    const retroSettlementMonth = /^\d{4}-\d{2}$/.test(requestedRetroMonth) && requestedRetroMonth > txMonth
      ? requestedRetroMonth
      : (txMonth && txMonth < todayMonth ? todayMonth : '')

    let poolId: number | null = null
    if (body.pool_id !== undefined && body.pool_id !== null && String(body.pool_id).trim() !== '') {
      poolId = await resolveValidDefaultPoolId(c.env.family_expense_portal_db, wsId, body.pool_id)
    } else if (category) {
      const catRow = await c.env.family_expense_portal_db
        .prepare(
          `SELECT c.default_pool_id
           FROM categories c
           JOIN budget_pools p
             ON p.id = c.default_pool_id
             AND p.workspace_id = c.workspace_id
             AND p.is_active = 1
           WHERE c.workspace_id = ? AND c.name = ? AND c.entry_type = ? AND c.is_active = 1
           LIMIT 1`
        )
        .bind(wsId, category, entryType)
        .first<{ default_pool_id: number | null }>()
      if (catRow?.default_pool_id) {
        poolId = Number(catRow.default_pool_id)
      }
    }

    if (!txDate || !/^\d{4}-\d{2}-\d{2}$/.test(txDate) || !memberName || !category || !(amountMmk > 0)) {
      return c.json({ error: 'Invalid input fields' }, 400)
    }

    let receiptKey: string | null = null
    const file = !isJson ? body.receipt : null
    if (file && typeof file === 'object' && 'arrayBuffer' in file && Number((file as File).size || 0) > 0) {
      const f = file as File
      const ext = (f.name || 'jpg').split('.').pop() || 'jpg'
      receiptKey = `ws_${wsId}/${txMonth}/${crypto.randomUUID()}.${ext}`
      await c.env.family_expense_receipts.put(receiptKey, await f.arrayBuffer(), {
        httpMetadata: { contentType: f.type || 'image/jpeg' },
      })
    }

    const db = c.env.family_expense_portal_db
    const txForWallet = { wallet_id: walletId, member_name: memberName, amount_mmk: amountMmk, entry_type: entryType, category, currency, payment_method: paymentMethod, notes }
    const insert = db.prepare(
      `INSERT INTO transactions
       (workspace_id, user_id, tx_date, tx_datetime, member_name, entry_type, category, amount_mmk, currency, payment_method, notes, receipt_key, pool_id, wallet_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(wsId, user.id, txDate, txDatetime, memberName, entryType, category, amountMmk, currency, paymentMethod, notes, receiptKey, poolId, walletId)
    const batchResults = await db.batch([insert, ...walletTransitionStatements(db, wsId, user.id, 'last_insert_rowid()', null, txForWallet)])
    const createdId = Number(batchResults[0]?.meta?.last_row_id || 0)
    if (!createdId) throw new Error('Failed to create transaction')

    if (/^\d{4}-\d{2}$/.test(retroSettlementMonth) && retroSettlementMonth > txMonth && entryType === 'Expense') {
      await syncRetroSettlementPair(c.env.family_expense_portal_db, wsId, user.id, createdId, retroSettlementMonth)
    } else {
      await syncCarryForwardPair(c.env.family_expense_portal_db, wsId, user.id, createdId)
      await applyRetroactiveReconciliation(c.env.family_expense_portal_db, wsId, user.id, txMonth, currency)
    }
    return c.json({ success: true, id: createdId, receipt_key: receiptKey, pool_id: poolId, wallet_id: walletId }, 201)
  } catch (err: any) {
    const message = err?.message || 'Failed to save transaction'
    return c.json({ error: message }, /wallet account|wallet currency|invalid wallet|wallet matches|wallet account or choose|multiple wallets/i.test(message) ? 400 : 500)
  }
})
//```[cite: 3, 4, 5]

//### ထည့်ပြီးရင် စစ်ကြည့်ရန်

//* Worker ကို deploy လုပ်ပါ။
//* Transaction အသစ်တစ်ခု ထည့်ကြည့်ပါ[cite: 4]။
//* D1 ထဲမှာ `SELECT id, tx_date, tx_datetime FROM transactions ORDER BY id DESC LIMIT 3;` လို့ ရိုက်ကြည့်ရင် `tx_datetime` column ထဲမှာ Save လုပ်လိုက်တဲ့ ISO timestamp ဝင်နေတာကို တွေ့ရပါလိမ့်မယ်[cite: 3, 4, 5]။

app.patch('/api/workspaces/:wsId/transactions/:id', async (c) => {
  try {
    const user = c.get('user')
    const wsId = c.req.param('wsId')
    const id = Number(c.req.param('id'))
    if (!(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)
    if (!id) return c.json({ error: 'Invalid transaction id' }, 400)

    await ensureBudgetPoolSchema(c.env.family_expense_portal_db)
    await ensureWalletSchema(c.env.family_expense_portal_db)
    const existing = await c.env.family_expense_portal_db
      .prepare('SELECT * FROM transactions WHERE id = ? AND workspace_id = ?')
      .bind(id, wsId)
      .first<any>()
    if (!existing) return c.json({ error: 'Transaction not found' }, 404)

    const contentType = c.req.header('content-type') || ''
    const isJson = contentType.includes('application/json')
    const body: Record<string, any> = isJson
      ? await c.req.json().catch(() => ({}))
      : await c.req.parseBody().catch(() => ({}))
    const txDate = typeof body.tx_date === 'string' && body.tx_date.trim() ? body.tx_date.trim() : existing.tx_date
    const memberName = typeof body.member_name === 'string' && body.member_name.trim() ? body.member_name.trim() : existing.member_name
    const entryType = typeof body.entry_type === 'string' && ['Income', 'Expense', 'Saving'].includes(body.entry_type) ? body.entry_type : existing.entry_type
    const category = typeof body.category === 'string' && body.category.trim() ? body.category.trim() : existing.category
    const amountMmk = body.amount !== undefined || body.amount_mmk !== undefined
      ? Number(String(body.amount ?? body.amount_mmk).replace(/,/g, ''))
      : existing.amount_mmk
    const currency = body.currency !== undefined
      ? (String(body.currency || 'MMK').trim().toUpperCase() || 'MMK')
      : (existing.currency || 'MMK')
    const paymentMethod = typeof body.payment_method === 'string' && body.payment_method.trim() ? body.payment_method.trim() : existing.payment_method
    const notes = body.notes !== undefined ? (body.notes ? String(body.notes).trim() : null) : existing.notes
    const requestedRetroMonth = String(body.retro_settlement_month || '').trim().slice(0, 7)
    const todayMonth = new Date().toISOString().slice(0, 7)
    const retroSettlementMonth = /^\d{4}-\d{2}$/.test(requestedRetroMonth) && requestedRetroMonth > String(txDate).slice(0, 7)
      ? requestedRetroMonth
      : (String(txDate).slice(0, 7) < todayMonth ? todayMonth : '')
    const poolId = body.pool_id !== undefined ? (body.pool_id ? Number(body.pool_id) : null) : existing.pool_id
    const nextWalletContext = { ...existing, member_name: memberName, entry_type: entryType, category, amount_mmk: amountMmk, currency, payment_method: paymentMethod, notes }
    const walletId = await resolveTransactionWallet(c.env.family_expense_portal_db, wsId, body, nextWalletContext, existing)
    const removeReceipt = String(body.remove_receipt || '').toLowerCase() === 'true' || String(body.remove_receipt || '') === '1'
    const uploadedFile = !isJson ? body.receipt : null
    const hasUploadedFile = uploadedFile && typeof uploadedFile === 'object' && 'arrayBuffer' in uploadedFile && Number((uploadedFile as File).size || 0) > 0

    if (!txDate || !memberName || !category || !(amountMmk > 0)) return c.json({ error: 'Invalid input fields' }, 400)

    let receiptKey = existing.receipt_key || null
    if (hasUploadedFile || removeReceipt) {
      if (existing.receipt_key) await c.env.family_expense_receipts.delete(existing.receipt_key).catch(() => {})
      receiptKey = null
    }
    if (hasUploadedFile) {
      const f = uploadedFile as File
      const ext = (f.name || 'jpg').split('.').pop() || 'jpg'
      receiptKey = `ws_${wsId}/${String(txDate).slice(0, 7)}/${crypto.randomUUID()}.${ext}`
      await c.env.family_expense_receipts.put(receiptKey, await f.arrayBuffer(), {
        httpMetadata: { contentType: f.type || 'image/jpeg' },
      })
    }

    const db = c.env.family_expense_portal_db
    const next = { ...nextWalletContext, wallet_id: walletId }
    const update = db.prepare(
      `UPDATE transactions
       SET tx_date = ?, member_name = ?, entry_type = ?, category = ?, amount_mmk = ?, currency = ?, payment_method = ?, notes = ?, receipt_key = ?, pool_id = ?, wallet_id = ?
       WHERE id = ? AND workspace_id = ?`
    ).bind(txDate, memberName, entryType, category, amountMmk, currency, paymentMethod, notes, receiptKey, poolId, walletId, id, wsId)
    await db.batch([update, ...walletTransitionStatements(db, wsId, user.id, id, existing, next)])

    const wasAutoReserve = existing.entry_type === 'Saving'
      && existing.category === 'Saving Reserve'
      && existing.notes === '[Sayin Cash Reserve] Surplus moved to Saving Reserve'
    const remainsAutoReserve = entryType === 'Saving'
      && category === 'Saving Reserve'
      && notes === '[Sayin Cash Reserve] Surplus moved to Saving Reserve'
    if (wasAutoReserve) {
      await ensureBudgetPoolSchema(c.env.family_expense_portal_db)
      if (remainsAutoReserve) {
        await c.env.family_expense_portal_db.prepare(`
          UPDATE cash_reserve_plans SET saving_transfer = ?, currency = ?, updated_at = datetime('now')
          WHERE workspace_id = ? AND tx_month = ?
        `).bind(Math.max(0, amountMmk), currency, wsId, existing.tx_month).run()
      } else {
        await c.env.family_expense_portal_db.prepare(`
          UPDATE cash_reserve_plans SET saving_transfer = 0, updated_at = datetime('now')
          WHERE workspace_id = ? AND tx_month = ?
        `).bind(wsId, existing.tx_month).run()
      }
    }

    const retroPair = await c.env.family_expense_portal_db
      .prepare('SELECT id FROM transactions WHERE workspace_id = ? AND notes = ? LIMIT 1')
      .bind(wsId, `[Sayin Retro Settlement] source_id:${id}`)
      .first<{ id: number }>()
    const wasRetroSettlement = String(existing.notes || '').startsWith('[Sayin Retro Settlement]') || !!retroPair
    const shouldRetroSettlement = wasRetroSettlement || (/^\d{4}-\d{2}$/.test(retroSettlementMonth) && retroSettlementMonth > String(txDate).slice(0, 7) && entryType === 'Expense')
    if (shouldRetroSettlement) {
      await syncRetroSettlementPair(c.env.family_expense_portal_db, wsId, user.id, id, retroSettlementMonth)
    } else if (!String(existing.notes || '').startsWith('[Sayin Carry Forward]')) {
      await syncCarryForwardPair(c.env.family_expense_portal_db, wsId, user.id, id)
    }
    const updatedTxMonth = String(txDate || existing.tx_date || '').slice(0, 7)
    if (existing.tx_month && existing.tx_month !== updatedTxMonth) {
      await applyRetroactiveReconciliation(c.env.family_expense_portal_db, wsId, user.id, existing.tx_month, existing.currency || 'MMK')
    }
    if (updatedTxMonth) {
      await applyRetroactiveReconciliation(c.env.family_expense_portal_db, wsId, user.id, updatedTxMonth, currency)
    }

    const updated = await c.env.family_expense_portal_db
      .prepare('SELECT * FROM transactions WHERE id = ? AND workspace_id = ?')
      .bind(id, wsId)
      .first()
    return c.json({ success: true, data: updated, receipt_key: receiptKey })
  } catch (err: any) {
    const message = err?.message || 'Failed to update transaction'
    return c.json({ error: message }, /wallet account|wallet currency|invalid wallet|wallet matches|wallet account or choose|multiple wallets/i.test(message) ? 400 : 500)
  }
})

app.delete('/api/workspaces/:wsId/transactions/:id', async (c) => {
  const user = c.get('user')
  const wsId = c.req.param('wsId')
  const id = Number(c.req.param('id'))
  if (!(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)
  if (!id) return c.json({ error: 'Invalid transaction id' }, 400)

  const db = c.env.family_expense_portal_db
  await ensureWalletSchema(db)
  const existing = await db
    .prepare('SELECT id, receipt_key, tx_month, entry_type, category, notes, amount_mmk, currency, wallet_id FROM transactions WHERE id = ? AND workspace_id = ?')
    .bind(id, wsId)
    .first<any>()
  if (!existing) return c.json({ error: 'Transaction not found' }, 404)

  if (existing.receipt_key) await c.env.family_expense_receipts.delete(existing.receipt_key).catch(() => {})
  await db.batch([
    ...walletTransitionStatements(db, wsId, user.id, id, existing, null),
    db.prepare('DELETE FROM transactions WHERE id = ? AND workspace_id = ?').bind(id, wsId),
  ])
  await syncRetroSettlementPair(c.env.family_expense_portal_db, wsId, user.id, id)
  if (!(String(existing.notes || '').startsWith('[Sayin Carry Forward]'))) {
    await syncCarryForwardPair(c.env.family_expense_portal_db, wsId, user.id, id)
  }
  if (existing.tx_month) {
    const wsCurRow = await c.env.family_expense_portal_db
      .prepare('SELECT currency FROM workspace_settings WHERE workspace_id = ?')
      .bind(wsId)
      .first<{ currency: string }>()
    await applyRetroactiveReconciliation(c.env.family_expense_portal_db, wsId, user.id, existing.tx_month, wsCurRow?.currency || 'MMK')
  }
  const isAutoReserveTransaction = existing.entry_type === 'Saving'
    && existing.category === 'Saving Reserve'
    && existing.notes === '[Sayin Cash Reserve] Surplus moved to Saving Reserve'
  if (isAutoReserveTransaction) {
    await ensureBudgetPoolSchema(c.env.family_expense_portal_db)
    await c.env.family_expense_portal_db.prepare(`
      UPDATE cash_reserve_plans
      SET saving_transfer = 0, updated_at = datetime('now')
      WHERE workspace_id = ? AND tx_month = ?
    `).bind(wsId, existing.tx_month).run()
    await c.env.family_expense_portal_db.prepare(`
      DELETE FROM cash_reserve_plans
      WHERE workspace_id = ? AND tx_month = ?
        AND saving_transfer = 0 AND saving_withdrawal = 0 AND carry_forward = 0
    `).bind(wsId, existing.tx_month).run()
  }
  return c.json({ success: true, deleted_id: id })
})

app.get('/api/workspaces/:wsId/summary', async (c) => {
  const user = c.get('user')
  const wsId = c.req.param('wsId')
  if (!(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)

  const month = c.req.query('month')
  if (!month) return c.json({ error: 'month query parameter is required' }, 400)

  // Run schema compatibility/backfill before any Dashboard totals are queried.
  //await ensureBudgetPoolSchema(c.env.family_expense_portal_db)
  // await c.env.family_expense_portal_db.prepare(`UPDATE transactions SET entry_type = 'Income' WHERE workspace_id = ? AND category = 'Carry to Next Month' AND notes LIKE '[Sayin Retro Settlement]%'`).bind(wsId).run()
  //await c.env.family_expense_portal_db.prepare(`UPDATE transactions SET entry_type = 'Expense' WHERE workspace_id = ? AND category = 'Carry from Previous Month' AND notes LIKE '[Sayin Retro Settlement]%'`).bind(wsId).run()
  //await repairRetroSettlementPairs(c.env.family_expense_portal_db, wsId, user.id)

  const totalsRow = await c.env.family_expense_portal_db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN t.entry_type = 'Income' AND LOWER(TRIM(COALESCE(t.category, ''))) <> 'carry from previous month' THEN t.amount_mmk ELSE 0 END), 0) AS total_income,
         COALESCE(SUM(CASE WHEN t.entry_type = 'Expense' AND LOWER(TRIM(COALESCE(t.category, ''))) NOT IN ('carry to next month', 'carry from previous month') THEN t.amount_mmk ELSE 0 END), 0) AS total_expense,
         COALESCE(SUM(CASE WHEN t.entry_type = 'Saving' THEN CASE WHEN t.category = 'Saving Withdrawal' THEN -t.amount_mmk ELSE t.amount_mmk END ELSE 0 END), 0) AS total_saving,
         COALESCE(SUM(CASE
           WHEN LOWER(TRIM(COALESCE(t.category, ''))) = 'carry to next month'
             THEN CASE WHEN COALESCE(t.notes, '') LIKE '[Sayin Retro Settlement]%' THEN t.amount_mmk ELSE -t.amount_mmk END
           WHEN t.entry_type = 'Income' AND LOWER(TRIM(COALESCE(t.category, ''))) = 'carry from previous month'
             THEN CASE WHEN COALESCE(t.notes, '') LIKE '[Sayin Retro Settlement]%' THEN -t.amount_mmk ELSE t.amount_mmk END
           ELSE 0 END), 0) AS total_carry_forward
       FROM transactions t
       LEFT JOIN workspace_settings ws ON ws.workspace_id = t.workspace_id
       WHERE t.workspace_id = ? AND t.tx_month = ?
         AND COALESCE(NULLIF(UPPER(t.native_currency), 'MMK'), NULLIF(UPPER(t.currency), ''), 'MMK') = COALESCE(NULLIF(UPPER(ws.currency), ''), 'MMK')`
    )
    .bind(wsId, month)
    .first<{ total_income: number; total_expense: number; total_saving: number; total_carry_forward: number }>()

  const manualSavingBalanceRow = await c.env.family_expense_portal_db
    .prepare(`SELECT COALESCE(SUM(CASE WHEN t.category = 'Saving Withdrawal' THEN -t.amount_mmk ELSE t.amount_mmk END), 0) AS manual_saving_balance
              FROM transactions t
              LEFT JOIN workspace_settings ws ON ws.workspace_id = t.workspace_id
              WHERE t.workspace_id = ? AND t.tx_month <= ? AND t.entry_type = 'Saving'
                AND t.category <> 'Saving Reserve'
                AND COALESCE(t.notes, '') NOT LIKE '%[Sayin Cash Reserve]%'
                AND COALESCE(NULLIF(UPPER(t.native_currency), 'MMK'), NULLIF(UPPER(t.currency), ''), 'MMK') = COALESCE(NULLIF(UPPER(ws.currency), ''), 'MMK')`)
    .bind(wsId, month)
    .first<{ manual_saving_balance: number }>()

  const { results: categories } = await c.env.family_expense_portal_db
    .prepare(
      `SELECT category, entry_type,
              COALESCE(NULLIF(UPPER(native_currency), 'MMK'), NULLIF(UPPER(currency), ''), 'MMK') AS currency,
              COUNT(*) AS tx_count, SUM(amount_mmk) AS total_mmk
       FROM transactions
       WHERE workspace_id = ? AND tx_month = ?
       GROUP BY COALESCE(NULLIF(UPPER(native_currency), 'MMK'), NULLIF(UPPER(currency), ''), 'MMK'), category, entry_type
       ORDER BY total_mmk DESC`
    )
    .bind(wsId, month)
    .all()

  const { results: currencyRows } = await c.env.family_expense_portal_db
    .prepare(
      `SELECT COALESCE(NULLIF(UPPER(native_currency), 'MMK'), NULLIF(UPPER(currency), ''), 'MMK') AS currency,
              entry_type, category, COUNT(*) AS tx_count, SUM(amount_mmk) AS total_amount,
              MAX(CASE WHEN COALESCE(notes, '') LIKE '[Sayin Retro Settlement]%' THEN 1 ELSE 0 END) AS is_retro_settlement
       FROM transactions
       WHERE workspace_id = ? AND tx_month = ?
       GROUP BY COALESCE(NULLIF(UPPER(native_currency), 'MMK'), NULLIF(UPPER(currency), ''), 'MMK'), entry_type, category
       ORDER BY currency ASC, entry_type ASC`
    )
    .bind(wsId, month)
    .all<any>()

  const currencyTotals: Record<string, { currency: string; income: number; expense: number; saving: number; carry_forward: number; count: number; net: number; after_saving: number }> = {}
  for (const row of currencyRows || []) {
    const currency = String(row.currency || 'MMK').toUpperCase()
    if (!currencyTotals[currency]) currencyTotals[currency] = { currency, income: 0, expense: 0, saving: 0, carry_forward: 0, count: 0, net: 0, after_saving: 0 }
    const amount = Number(row.total_amount || 0)
    const count = Number(row.tx_count || 0)
    const item = currencyTotals[currency]
    const category = String(row.category || '').trim().toLowerCase()
    if (category === 'carry to next month') item.carry_forward += Number(row.is_retro_settlement) ? amount : -amount
    else if (category === 'carry from previous month') item.carry_forward += Number(row.is_retro_settlement) ? -amount : amount
    else if (row.entry_type === 'Income') item.income += amount
    else if (row.entry_type === 'Saving') item.saving += row.category === 'Saving Withdrawal' ? -amount : amount
    else item.expense += amount
    item.count += count
    item.net = item.income - item.expense + item.carry_forward
    item.after_saving = item.net - item.saving
  }

  const pools = await getPoolsWithBalances(c.env.family_expense_portal_db, wsId, user.id, month)
  const totalAllocated = pools.reduce((acc, p) => acc + p.allocated_amount, 0)
  const totalPoolRemaining = pools.reduce((acc, p) => acc + p.remaining_balance, 0)

  const totalIncome = Number(totalsRow?.total_income || 0)
  const totalExpense = Number(totalsRow?.total_expense || 0)
  const totalSaving = Number(totalsRow?.total_saving || 0)
  const totalCarryForward = Number(totalsRow?.total_carry_forward || 0)
  const manualSavingBalance = Math.max(0, Number(manualSavingBalanceRow?.manual_saving_balance || 0))

  return c.json({
    workspace_id: wsId,
    month,
    summary: {
      total_income: totalIncome,
      total_expense: totalExpense,
      total_saving: totalSaving,
      total_carry_forward: totalCarryForward,
      manual_saving_balance: manualSavingBalance,
      net_balance: Math.max(0, totalIncome - totalExpense - totalSaving + totalCarryForward),
      total_pool_allocated: totalAllocated,
      total_pool_remaining: totalPoolRemaining,
      unallocated_income: totalIncome - totalAllocated,
    },
    categories,
    currency_totals: Object.values(currencyTotals),
    pools,
  })
})

// ---------------------------------------------------------------------------
// Period summary (Daily / Weekly) — Net Balance Card + Remaining Pool Balance
// ---------------------------------------------------------------------------
type PeriodGranularity = 'day' | 'week'
// 1 = Monday-start week, 0 = Sunday-start week.
const WEEK_STARTS_ON: 0 | 1 = 1

function isValidDateString(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const d = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value
}

function addDaysToDateString(date: string, days: number) {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

function monthEndDateString(month: string) {
  const [y, m] = month.split('-').map(Number)
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10)
}

// day  : start = end = date
// week : the week containing `date`, clamped to the month of `date` so it
//        always lines up with the monthly Pool budget (month = date.slice(0, 7)).
function resolvePeriodRange(granularity: PeriodGranularity, date: string) {
  const month = date.slice(0, 7)
  const monthStart = `${month}-01`
  const monthEnd = monthEndDateString(month)
  if (granularity === 'day') {
    return { granularity, date, month, month_start: monthStart, month_end: monthEnd, start_date: date, end_date: date, week_start: null as string | null, week_end: null as string | null }
  }
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay()
  const offset = (dow - WEEK_STARTS_ON + 7) % 7
  const weekStart = addDaysToDateString(date, -offset)
  const weekEnd = addDaysToDateString(weekStart, 6)
  return {
    granularity,
    date,
    month,
    month_start: monthStart,
    month_end: monthEnd,
    start_date: weekStart < monthStart ? monthStart : weekStart,
    end_date: weekEnd > monthEnd ? monthEnd : weekEnd,
    week_start: weekStart as string | null,
    week_end: weekEnd as string | null,
  }
}

async function getPeriodSummary(db: D1Database, wsId: string, userId: number, granularity: PeriodGranularity, date: string) {
  const range = resolvePeriodRange(granularity, date)

  const wsRow = await db
    .prepare('SELECT currency FROM workspace_settings WHERE workspace_id = ?')
    .bind(wsId)
    .first<{ currency: string }>()
  const currency = String(wsRow?.currency || 'MMK').toUpperCase()

  // Same expressions as GET /summary so period totals reconcile with the monthly card.
  const catExpr = `LOWER(TRIM(COALESCE(t.category, '')))`
  const incomeExpr = `CASE WHEN t.entry_type = 'Income' AND ${catExpr} <> 'carry from previous month' THEN t.amount_mmk ELSE 0 END`
  const expenseExpr = `CASE WHEN t.entry_type = 'Expense' AND ${catExpr} NOT IN ('carry to next month', 'carry from previous month') THEN t.amount_mmk ELSE 0 END`
  const savingExpr = `CASE WHEN t.entry_type = 'Saving' THEN CASE WHEN t.category = 'Saving Withdrawal' THEN -t.amount_mmk ELSE t.amount_mmk END ELSE 0 END`
  const carryExpr = `CASE
      WHEN ${catExpr} = 'carry to next month'
        THEN CASE WHEN COALESCE(t.notes, '') LIKE '[Sayin Retro Settlement]%' THEN t.amount_mmk ELSE -t.amount_mmk END
      WHEN t.entry_type = 'Income' AND ${catExpr} = 'carry from previous month'
        THEN CASE WHEN COALESCE(t.notes, '') LIKE '[Sayin Retro Settlement]%' THEN -t.amount_mmk ELSE t.amount_mmk END
      ELSE 0 END`
  // Informational: the part of Saving that is an automatic Cash Reserve transfer.
  const reserveExpr = `CASE WHEN t.entry_type = 'Saving' AND (t.category = 'Saving Reserve' OR COALESCE(t.notes, '') LIKE '%[Sayin Cash Reserve]%') THEN t.amount_mmk ELSE 0 END`

  const d = `substr(t.tx_date, 1, 10)`
  const inPeriod = `${d} BETWEEN ?4 AND ?5` // start_date .. end_date
  const upToEnd = `${d} <= ?5`              // month start (via tx_month) .. end_date
  const sum = (cond: string, expr: string) => `COALESCE(SUM(CASE WHEN ${cond} THEN (${expr}) ELSE 0 END), 0)`

  const totals = await db
    .prepare(
      `SELECT
         ${sum(inPeriod, incomeExpr)}  AS p_income,
         ${sum(inPeriod, expenseExpr)} AS p_expense,
         ${sum(inPeriod, savingExpr)}  AS p_saving,
         ${sum(inPeriod, carryExpr)}   AS p_carry,
         ${sum(inPeriod, reserveExpr)} AS p_reserve,
         ${sum(upToEnd, incomeExpr)}   AS c_income,
         ${sum(upToEnd, expenseExpr)}  AS c_expense,
         ${sum(upToEnd, savingExpr)}   AS c_saving,
         ${sum(upToEnd, carryExpr)}    AS c_carry,
         ${sum(upToEnd, reserveExpr)}  AS c_reserve
       FROM transactions t
       WHERE t.workspace_id = ?1 AND t.tx_month = ?2
         AND COALESCE(NULLIF(UPPER(t.native_currency), 'MMK'), NULLIF(UPPER(t.currency), ''), 'MMK') = ?3`
    )
    .bind(wsId, range.month, currency, range.start_date, range.end_date)
    .first<Record<string, number>>()

  const n = (key: string) => Number(totals?.[key] || 0)
  const period = { income: n('p_income'), expense: n('p_expense'), saving: n('p_saving'), carry_forward: n('p_carry'), cash_reserve: n('p_reserve') }
  const cumulative = { income: n('c_income'), expense: n('c_expense'), saving: n('c_saving'), carry_forward: n('c_carry'), cash_reserve: n('c_reserve') }

  const periodNet = period.income - period.expense - period.saving
  const cumulativeRawNet = cumulative.income - cumulative.expense - cumulative.saving + cumulative.carry_forward

  // Pool envelopes: allocation comes from getPoolsWithBalances (budget_pools +
  // budget_pool_overrides, and default-pool seeding) so it matches /summary.
  const monthPools = await getPoolsWithBalances(db, wsId, userId, range.month)
  const { results: spentRows } = await db
    .prepare(
      `SELECT t.pool_id,
              ${sum(inPeriod, 't.amount_mmk')} AS period_spent,
              ${sum(upToEnd, 't.amount_mmk')}  AS cumulative_spent
       FROM transactions t
       WHERE t.workspace_id = ?1 AND t.tx_month = ?2 AND t.entry_type = 'Expense' AND t.pool_id IS NOT NULL
         AND COALESCE(NULLIF(UPPER(t.native_currency), 'MMK'), NULLIF(UPPER(t.currency), ''), 'MMK') = ?3
       GROUP BY t.pool_id`
    )
    .bind(wsId, range.month, currency, range.start_date, range.end_date)
    .all<{ pool_id: number; period_spent: number; cumulative_spent: number }>()
  const spentByPool = new Map<number, { period: number; cumulative: number }>()
  for (const r of spentRows || []) spentByPool.set(Number(r.pool_id), { period: Number(r.period_spent || 0), cumulative: Number(r.cumulative_spent || 0) })

  const pools = monthPools.map((p) => {
    const spent = spentByPool.get(p.id)
    const allocated = Number(p.allocated_amount || 0)
    const cumulativeSpent = spent?.cumulative || 0
    const remaining = allocated - cumulativeSpent
    const utilizationPct = allocated > 0 ? Math.round((cumulativeSpent / allocated) * 1000) / 10 : 0
    return {
      id: p.id,
      pool_name: p.pool_name,
      color_tag: p.color_tag,
      allocated_amount: allocated,
      period_spent: spent?.period || 0,
      cumulative_spent: cumulativeSpent,
      remaining_balance: remaining,
      utilization_pct: utilizationPct,
      status: remaining < 0 ? 'over_budget' : utilizationPct >= 80 ? 'warning' : 'healthy',
    }
  })

  return {
    currency,
    period: range,
    net_balance_card: {
      period_net: periodNet,
      period,
      cumulative_net: Math.max(0, cumulativeRawNet), // clamped like /summary net_balance
      cumulative_raw_net: cumulativeRawNet,
      cumulative,
    },
    pools_summary: {
      total_allocated: pools.reduce((s, p) => s + p.allocated_amount, 0),
      total_period_spent: pools.reduce((s, p) => s + p.period_spent, 0),
      total_cumulative_spent: pools.reduce((s, p) => s + p.cumulative_spent, 0),
      total_remaining: pools.reduce((s, p) => s + p.remaining_balance, 0),
      pools,
    },
  }
}

app.get('/api/workspaces/:wsId/period-summary', async (c) => {
  const user = c.get('user')
  const wsId = c.req.param('wsId')
  if (!(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)

  const granularity = String(c.req.query('granularity') || 'day').toLowerCase()
  if (granularity !== 'day' && granularity !== 'week') return c.json({ error: "granularity must be 'day' or 'week'" }, 400)
  const date = String(c.req.query('date') || toMyanmarDateTimeString().slice(0, 10)).trim()
  if (!isValidDateString(date)) return c.json({ error: 'date must be a valid YYYY-MM-DD' }, 400)

  const result = await getPeriodSummary(c.env.family_expense_portal_db, wsId, user.id, granularity, date)
  return c.json({ workspace_id: wsId, ...result })
})

app.get('/api/receipts/*', async (c) => {
  const user = c.get('user')
  const rawKey = c.req.path.replace('/api/receipts/', '')
  let key = rawKey
  try {
    // Frontend encodes the complete R2 key, including its slash separators.
    // Decode it before checking workspace access and looking it up in R2.
    key = decodeURIComponent(rawKey)
  } catch {
    return c.json({ error: 'Invalid receipt key' }, 400)
  }
  const parts = key.split('/')
  const wsPart = parts[0]?.startsWith('ws_') ? parts[0].slice(3) : ''

  if (wsPart) {
    const ok = await hasWorkspaceAccess(c.env.family_expense_portal_db, wsPart, user)
    if (!ok) return c.json({ error: 'Forbidden' }, 403)
  } else if (!key.startsWith(`u_${user.id}/`) && !(await isPortalAdmin(c.env.family_expense_portal_db, user.email))) {
    return c.json({ error: 'Forbidden' }, 403)
  }

  const object = await c.env.family_expense_receipts.get(key)
  if (!object) return c.json({ error: 'Receipt not found' }, 404)

  const headers = new Headers()
  object.writeHttpMetadata(headers)
  headers.set('etag', object.httpEtag)
  return new Response(object.body, { headers })
})

// Portal Admin Endpoints
app.get('/api/admin/overview', async (c) => {
  const db = c.env.family_expense_portal_db
  await ensureAdminTable(db)

  const usersCount = await db.prepare('SELECT COUNT(*) AS cnt FROM users').first<{ cnt: number }>()
  const wsCount = await db.prepare('SELECT COUNT(*) AS cnt FROM workspace_settings').first<{ cnt: number }>()
  const txCount = await db.prepare('SELECT COUNT(*) AS cnt FROM transactions').first<{ cnt: number }>()
  const adminsRes = await db.prepare('SELECT email, added_by, created_at FROM admin_users ORDER BY created_at ASC').all()

  return c.json({
    global_admin: GLOBAL_ADMIN_EMAIL,
    counts: {
      users: Number(usersCount?.cnt || 0),
      workspaces: Number(wsCount?.cnt || 0),
      transactions: Number(txCount?.cnt || 0),
    },
    admins: adminsRes.results || [],
  })
})

app.get('/api/admin/users', async (c) => {
  const db = c.env.family_expense_portal_db
  await ensureAdminTable(db)

  const { results } = await db
    .prepare(
      `SELECT u.id, u.email, u.display_name, u.created_at,
              COUNT(DISTINCT wm.workspace_id) AS workspace_count
       FROM users u
       LEFT JOIN workspace_members wm ON wm.user_id = u.id
       GROUP BY u.id
       ORDER BY u.id DESC`
    )
    .all()

  const adminsRes = await db.prepare('SELECT email FROM admin_users').all<{ email: string }>()
  const extraSet = new Set((adminsRes.results || []).map((r) => normalizeEmail(r.email)))

  const enriched = (results || []).map((u: any) => {
    const em = normalizeEmail(u.email)
    const admin_level = em === GLOBAL_ADMIN_EMAIL ? 'global_admin' : extraSet.has(em) ? 'admin' : 'user'
    return { ...u, admin_level }
  })

  return c.json({ data: enriched })
})

app.post('/api/admin/users/admins', async (c) => {
  const user = c.get('user')
  if (normalizeEmail(user.email) !== GLOBAL_ADMIN_EMAIL) {
    return c.json({ error: 'Only Global Admin can add admins.' }, 403)
  }

  const body = await c.req.json().catch(() => ({}))
  const targetEmail = normalizeEmail(body.email)
  if (!targetEmail || !targetEmail.includes('@')) {
    return c.json({ error: 'Valid email is required' }, 400)
  }
  if (targetEmail === GLOBAL_ADMIN_EMAIL) {
    return c.json({ error: 'Already Global Admin' }, 400)
  }

  const db = c.env.family_expense_portal_db
  await ensureAdminTable(db)
  await db
    .prepare('INSERT OR IGNORE INTO admin_users (email, added_by) VALUES (?, ?)')
    .bind(targetEmail, user.email)
    .run()

  return c.json({ success: true, email: targetEmail }, 201)
})

app.delete('/api/admin/users/admins/:email', async (c) => {
  const user = c.get('user')
  if (normalizeEmail(user.email) !== GLOBAL_ADMIN_EMAIL) {
    return c.json({ error: 'Only Global Admin can remove admins.' }, 403)
  }

  const targetEmail = normalizeEmail(decodeURIComponent(c.req.param('email') || ''))
  if (!targetEmail || targetEmail === GLOBAL_ADMIN_EMAIL) {
    return c.json({ error: 'Cannot remove Global Admin' }, 400)
  }

  const db = c.env.family_expense_portal_db
  await ensureAdminTable(db)
  await db.prepare('DELETE FROM admin_users WHERE lower(email) = ?').bind(targetEmail).run()

  return c.json({ success: true, removed_email: targetEmail })
})

app.get('/api/admin/workspaces', async (c) => {
  const db = c.env.family_expense_portal_db
  const { results } = await db
    .prepare(
      `SELECT ws.workspace_id, ws.workspace_name, ws.currency, ws.user_id AS owner_user_id,
              u.email AS owner_email, u.display_name AS owner_name,
              (SELECT COUNT(*) FROM workspace_members wm WHERE wm.workspace_id = ws.workspace_id) AS member_count,
              (SELECT COUNT(*) FROM transactions t WHERE t.workspace_id = ws.workspace_id) AS tx_count
       FROM workspace_settings ws
       LEFT JOIN users u ON u.id = ws.user_id
       ORDER BY ws.workspace_id ASC`
    )
    .all()

  return c.json({ data: results })
})

app.get('/api/admin/transactions', async (c) => {
  const db = c.env.family_expense_portal_db
  await ensureBudgetPoolSchema(db)
  const wsId = String(c.req.query('workspace_id') || '').trim()
  const month = String(c.req.query('month') || '').trim()

  let query = `
    SELECT t.*, p.pool_name, u.email AS creator_email, u.display_name AS creator_name
    FROM transactions t
    LEFT JOIN budget_pools p ON p.id = t.pool_id
    LEFT JOIN users u ON u.id = t.user_id
    WHERE 1=1
  `
  const params: string[] = []
  if (wsId) {
    query += ' AND t.workspace_id = ?'
    params.push(wsId)
  }
  if (month) {
    query += ' AND t.tx_month = ?'
    params.push(month)
  }
  query += ' ORDER BY t.tx_date DESC, t.id DESC LIMIT 200'

  const { results } = await db.prepare(query).bind(...params).all()
  return c.json({ data: results })
})
app.get('/api/workspaces/:wsId/summary-range', async (c) => {
  const user = c.get('user')
  const wsId = c.req.param('wsId')
  if (!(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)

  const fromMonth = String(c.req.query('from') || '').trim()
  const toMonth = String(c.req.query('to') || '').trim()
  if (!/^\d{4}-\d{2}$/.test(fromMonth) || !/^\d{4}-\d{2}$/.test(toMonth)) {
    return c.json({ error: 'from and to (YYYY-MM) are required' }, 400)
  }

  const wsRow = await c.env.family_expense_portal_db
    .prepare('SELECT currency FROM workspace_settings WHERE workspace_id = ?')
    .bind(wsId)
    .first<{ currency: string }>()
  const wsCurrency = String(wsRow?.currency || 'MMK').toUpperCase()

  const { results } = await c.env.family_expense_portal_db
    .prepare(
      `SELECT
         tx_month AS month,
         COALESCE(SUM(CASE WHEN entry_type = 'Income' AND LOWER(TRIM(COALESCE(category, ''))) <> 'carry from previous month' THEN amount_mmk ELSE 0 END), 0) AS total_income,
         COALESCE(SUM(CASE WHEN entry_type = 'Expense' AND LOWER(TRIM(COALESCE(category, ''))) NOT IN ('carry to next month', 'carry from previous month') THEN amount_mmk ELSE 0 END), 0) AS total_expense,
         COALESCE(SUM(CASE WHEN entry_type = 'Saving' THEN CASE WHEN category = 'Saving Withdrawal' THEN -amount_mmk ELSE amount_mmk END ELSE 0 END), 0) AS total_saving,
         COALESCE(SUM(CASE
           WHEN LOWER(TRIM(COALESCE(category, ''))) = 'carry to next month'
             THEN CASE WHEN COALESCE(notes, '') LIKE '[Sayin Retro Settlement]%' THEN amount_mmk ELSE -amount_mmk END
           WHEN entry_type = 'Income' AND LOWER(TRIM(COALESCE(category, ''))) = 'carry from previous month'
             THEN CASE WHEN COALESCE(notes, '') LIKE '[Sayin Retro Settlement]%' THEN -amount_mmk ELSE amount_mmk END
           ELSE 0 END), 0) AS total_carry_forward
       FROM transactions
       WHERE workspace_id = ? AND tx_month BETWEEN ? AND ?
         AND COALESCE(NULLIF(UPPER(native_currency), 'MMK'), NULLIF(UPPER(currency), ''), 'MMK') = ?
       GROUP BY tx_month
       ORDER BY tx_month ASC`
    )
    .bind(wsId, fromMonth, toMonth, wsCurrency)
    .all()

  return c.json({ workspace_id: wsId, currency: wsCurrency, data: results || [] })
})

app.post('/api/workspaces/:wsId/transactions/batch-delete', async (c) => {
  const user = c.get('user')
  const wsId = c.req.param('wsId')
  if (!(await hasWorkspaceAccess(c.env.family_expense_portal_db, wsId, user))) return c.json({ error: 'Forbidden' }, 403)

  const body = await c.req.json().catch(() => ({}))
  const ids = Array.isArray(body.ids) ? body.ids.map(Number).filter((n: number) => Number.isFinite(n) && n > 0) : []
  if (!ids.length) return c.json({ error: 'ids array is required' }, 400)

  const db = c.env.family_expense_portal_db
  await ensureBudgetPoolSchema(db)
  await ensureWalletSchema(db)
  const uniqueIds = [...new Set(ids)]
  const rows = await Promise.all(uniqueIds.map((id) => db.prepare('SELECT id, receipt_key, tx_month, currency, wallet_id, amount_mmk, entry_type, category FROM transactions WHERE id = ? AND workspace_id = ?').bind(id, wsId).first<any>()))
  const existing = rows.filter(Boolean)
  const deleteStatements: any[] = []
  for (const row of existing) {
    deleteStatements.push(...walletTransitionStatements(db, wsId, user.id, Number(row.id), row, null))
    deleteStatements.push(db.prepare('DELETE FROM transactions WHERE id = ? AND workspace_id = ?').bind(row.id, wsId))
  }
  if (deleteStatements.length) await db.batch(deleteStatements)
  for (const row of existing) {
    if (row.receipt_key) await c.env.family_expense_receipts.delete(row.receipt_key).catch(() => {})
    await syncRetroSettlementPair(db, wsId, user.id, Number(row.id))
    await syncCarryForwardPair(db, wsId, user.id, Number(row.id))
    if (row.tx_month) await applyRetroactiveReconciliation(db, wsId, user.id, String(row.tx_month), String(row.currency || 'MMK'))
  }
  return c.json({ success: true, deleted_count: existing.length })
})
export default app
