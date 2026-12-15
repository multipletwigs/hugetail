/** Issuer APY for display only. Settlement always uses the keeper's price feed. */
export function parseUsdyApy(html: string): number {
  // Ondo embeds assetData in the server-rendered product page. Limit the
  // match to USDY's own object so unrelated products cannot supply its APY.
  const data = html.replaceAll('\\"', '"').match(/"assetData"\s*:\s*\{([^{}]{1,1024})/)?.[1]
  const value = data?.match(/"apy"\s*:\s*(\d+(?:\.\d+)?)\s*(?=,|$)/)?.[1]
  const apy = Number(value)
  if (!data || !/"symbol"\s*:\s*"usdy"/i.test(data) || !Number.isFinite(apy) || apy > 100) {
    throw new Error("Missing or invalid USDY APY on Ondo product page")
  }
  return Math.round(apy * 100) / 100
}

export async function fetchUsdyYield() {
  const response = await fetch("https://ondo.finance/usdy", { signal: AbortSignal.timeout(8000) })
  if (!response.ok) throw new Error(`Ondo USDY HTTP ${response.status}`)
  return { apyPct: parseUsdyApy(await response.text()), fetchedAt: Date.now() }
}
