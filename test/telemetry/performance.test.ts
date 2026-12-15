import test from "node:test"
import assert from "node:assert/strict"
import {
  addPerformance,
  asPerformanceHistogram,
  performanceSample,
  summarizePerformance,
  type PerformanceHistogram,
} from "../../src/telemetry/performance.ts"

function merge(samples: Array<PerformanceHistogram | undefined>): PerformanceHistogram {
  const target: PerformanceHistogram = { version: 1 }
  for (const sample of samples) {
    if (sample) addPerformance(target, sample)
  }
  return target
}

test("summarizePerformance excludes 0 rate bin from median and sample count", () => {
  const hist = merge([
    performanceSample(0, 100),
    performanceSample(0, 100),
    performanceSample(0, 100),
    performanceSample(10, 200),
    performanceSample(20, 300),
  ])

  const summary = summarizePerformance(hist)
  assert.equal(summary.outputTokensPerSecondSamples, 2)
  assert.equal(summary.medianOutputTokensPerSecond, 9.6)
})

test("summarizePerformance returns null median and 0 samples when all rate bins are 0", () => {
  const hist = merge([
    performanceSample(0, 150),
    performanceSample(0, 250),
  ])

  const summary = summarizePerformance(hist)
  assert.equal(summary.medianOutputTokensPerSecond, null)
  assert.equal(summary.outputTokensPerSecondSamples, 0)
})

test("summarizePerformance leaves TTFT metrics unchanged when rate 0 bins are filtered", () => {
  const withZeroRates = merge([
    performanceSample(0, 100),
    performanceSample(0, 200),
    performanceSample(15, 300),
  ])
  const withoutRates = asPerformanceHistogram({
    version: 1,
    observedTtftMs: withZeroRates.observedTtftMs,
  })

  const a = summarizePerformance(withZeroRates)
  const b = summarizePerformance(withoutRates)
  assert.equal(a.observedTtftSamples, 3)
  assert.equal(a.medianObservedTtftMs, b.medianObservedTtftMs)
  assert.equal(a.p95ObservedTtftMs, b.p95ObservedTtftMs)
})

test("summarizePerformance handles empty and undefined histograms", () => {
  for (const hist of [undefined, { version: 1 } satisfies PerformanceHistogram]) {
    assert.deepEqual(summarizePerformance(hist), {
      medianOutputTokensPerSecond: null,
      outputTokensPerSecondSamples: 0,
      medianObservedTtftMs: null,
      p95ObservedTtftMs: null,
      observedTtftSamples: 0,
    })
  }
})
