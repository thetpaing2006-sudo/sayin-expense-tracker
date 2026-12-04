// Frontend: ONE request feeds both cards (Net Balance Card + Remaining Pool Balance).
// Adapt `API_BASE` / auth header to however your app already calls the API.
export type PeriodGranularity = 'day' | 'week'

export interface PeriodSummaryResponse {
  workspace_id: string
  currency: string
  period: {
    granularity: PeriodGranularity; date: string; month: string
    month_start: string; month_end: string
    start_date: string; end_date: string
    week_start: string | null; week_end: string | null
  }
  net_balance_card: {
    period_net: number
    period: { income: number; expense: number; saving: number; carry_forward: number; cash_reserve: number }
    cumulative_net: number
    cumulative_raw_net: number
    cumulative: { income: number; expense: number; saving: number; carry_forward: number; cash_reserve: number }
  }
  pools_summary: {
    total_allocated: number; total_period_spent: number; total_cumulative_spent: number; total_remaining: number
    pools: Array<{
      id: number; pool_name: string; color_tag: string
      allocated_amount: number; period_spent: number; cumulative_spent: number
      remaining_balance: number; utilization_pct: number; status: 'healthy' | 'warning' | 'over_budget'
    }>
  }
}

export async function fetchPeriodSummary(
  apiBase: string, wsId: string, granularity: PeriodGranularity, date: string, headers: HeadersInit = {}
): Promise<PeriodSummaryResponse> {
  const qs = new URLSearchParams({ granularity, date })
  const res = await fetch(`${apiBase}/api/workspaces/${wsId}/period-summary?${qs}`, { headers })
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`)
  return res.json()
}

/* React usage sketch:

const [granularity, setGranularity] = useState<PeriodGranularity>('day')
const [date, setDate] = useState(todayYmd)
const [data, setData] = useState<PeriodSummaryResponse | null>(null)

useEffect(() => {
  let alive = true
  fetchPeriodSummary(API_BASE, wsId, granularity, date, authHeaders).then(d => alive && setData(d))
  return () => { alive = false }
}, [wsId, granularity, date])   // toggle or date change -> one refetch -> both cards update

<RemainingPoolCard pools={data?.pools_summary} />
<NetBalanceCard card={data?.net_balance_card} period={data?.period} />
*/
