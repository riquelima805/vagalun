# Capacity report — Vagalun Lab node

**Device tested:** Motorola One· Snapdragon 710 (SDM710) · 4 GB of RAM
**Test session:** Nov 18, 2026 · **App:** `0.6-lab` · **Path:** generator (browser) → relay `signal.vagalun.shop` → node
**Document status:** measurements from a single session + estimated projection for 2026 devices with 12 GB (section 7)


---

## 1. Environment

### Node hardware (from the app export)

| Item | Value |
|---|---|
| Model | Motorola One Fusion (`astro`), board `sdm710` |
| CPU | Snapdragon 710, 8 cores: 6 efficiency (Cortex-A55 class, 1.71 GHz) + 2 high-performance (Cortex-A75 class, 2.21 GHz) |
| RAM | 3.8 GB usable (4 GB) + 2 GB of swap |
| System | Android 11 (SDK 30), kernel 4.9.227 |
| Storage | ~109 GB (48 GB free) |
| Network during the test | 4G (cellular), **VPN active**, connection marked as metered (`metered`) |
| Power | Charging for almost the entire session (battery 44% → 98%) |

### Node configuration

| Parameter | Value |
|---|---|
| `maxConcurrent` (sandboxes running) | 12 |
| `maxQueue` | 105 (total queue + execution capacity = 117) |
| `maxPerSite` | 4 |
| `maxWarm` | 10 |
| CPU admission (configured ceiling) | 80% |

### Load generator (`forca-bruta.html`)

- Runs in the PC browser. Each request carries a **fresh Ed25519 signature** (WebCrypto), like the real gateway.
- Distributes requests **round-robin** across the WebSocket connections (4 in the tests).
- **Ramp mode:** fixed rate per step, open-loop (fires without waiting for a response; cap of 5000 in flight).
- **Closed mode:** N requests in flight at the same time, to measure saturation.
- Pass criterion: p95 ≤ 1000 ms and ≤ 1% not ok. Timeout per request: 10 s. 20 s per step, 5 s pause.

---

## 3. Measured results

### 3.1 Ramp with 3 sites (`stress1,stress2,stress3`)

| Route | 10 req/s (p95) | 25 req/s (p95) | 50 req/s (p95) | 100 req/s (p95 / ok/s) | 200 req/s (ok/s) |
|---|---|---|---|---|---|
| `/read` | 835 ms | 275 ms | 260 ms | **635 ms / 99.9** | 160 (799 errors) |
| `/write` | 835 ms | 270 ms | 1068 ms ✗ | **466 ms / 99.9** | 159.6 (799 errors, 8 refusals) |
| `/cpu` | 1070 ms ✗ | 610 ms | 2052 ms ✗ | **507 ms / 99.9** | 30.1 (3396 timeouts, **network dropped**) |
| `/ping` | 274 ms | 315 ms | 2419 ms ✗ | **299 ms / 99.9** | 151 (799 errors, 179 refusals) |
| `/big` (256 KB) | 0.3 ok/s (161 timeouts) ✗ | 0 ok ✗ | — | — | — |

Readings:

- **100 req/s is the highest step that passed on all light routes**, with 99.9 ok/s and p95 below 650 ms.
- **The high p95 at 50 req/s is not load:** the same test passes at 100 req/s with p95 of 300 to 500 ms, and the node's time (wall) was 6 to 9 ms. It is 4G network jitter.
- **The high p95 at the 10 req/s step is cold start** of the sandboxes (the first requests of each site).
- **200 step:** ok/s stalls at ~150 to 160 on three different routes, with **exactly 799 errors** on all of them. The node recorded `failed = 0` at this step. This points to a **limit before the node** (relay or connections: 4 WS × 40 req/s = 160). Hypothesis not confirmed; see section 8.
- **`/cpu` at 200:** the network drop during the step invalidates this result. No reliable number.
- **`/big`:** did not pass even 10 req/s. It is the phone's bandwidth limit (256 KB × 10/s = ~20 Mbps against ~15 Mbps of reported upload) combined with a ~1.4 s cold start. It does not measure the node.

### 3.2 Steps above the peak (`/ping`, ramp)

| Step | ok/s | p95 | Refusals | Errors |
|---|---|---|---|---|
| 200 req/s | 116.3 | 4942 ms | 874 | 799 |
| 300 req/s | 75.7 | 1385 ms | 1684 | 2512 |

The node refuses with **"admission refused"** (1767) and **"queue full"** (978). It stopped after 2 consecutive failed steps.

### 3.3 Closed with 9 sites (`stress45, stress25, stress39, 556, 899, 897489, 233, 799, e565`)

| In flight | `/ping` ok/s | `/ping` p95 | `/read` ok/s | `/read` p95 |
|---|---|---|---|---|
| 10 | 14.9 | 920 ms | 15.1 | 842 ms |
| 25 | 36.9 | 845 ms | 37.8 | 813 ms |
| 50 | **66.6** | 963 ms | **72.5** | 879 ms |
| 100 | 107.3 | 1295 ms ✗ | 104.9 | 1460 ms ✗ |
| 200 | 86 (+1270 refusals) | 1617 ms ✗ | 72.5 (+1372 refusals) | 1845 ms ✗ |

Readings:

- **Throughput stops growing at ~105 req/s.** With p95 below 1 s, the stable point is **50 in flight → 65 to 72 req/s**.
- **With 200 in flight, the "failure" is the queue protecting the node:** 200 − 117 of capacity ≈ 83 requests refused immediately. Errors and timeouts stayed at **0**.
- **In closed mode, p95 rises on its own near saturation** (latency ≈ N ÷ throughput). The "FAIL" at 100 in flight is just p95 going over 1 s, with normal throughput and no errors.
- **The ~650 ms latency with only 10 in flight** is the signature of the pool problem (section 4.3). With 3 sites, the same scenario had a p50 of ~160 ms.

---

## 4. Node telemetry

### 4.1 CPU

| Process | CPU at peak | Note |
|---|---|---|
| `main` (app, relay, signatures, serialization) | **380 to 430%** (max. 428.5%) | ~3 to 4 ms of CPU per request |
| Sandboxes (Lua) | 30 to 55% combined | 1 to 2 ms per request ("node: cpu p50") |
| `:db` (SQLite) | 5 to 18% (max. 30%) | average of 2.3% over the session |
| **Whole app** | **up to 501% = 62.6% of the 8 cores** | peak reading at 22:49:12 (12 sandboxes) |

- The **whole-system CPU was not collected** (`systemBusyPctMax = 0`).
- `main` alone occupies ~4 cores. Since the device has 6 slow cores and 2 fast ones, ~60% of the total is already close to what it delivers.
- **Served at peak:** up to 2170 requests per 15 s (~145 req/s) with 3 sites, 0 refusals.

### 4.2 Memory

| Item | Value |
|---|---|
| RSS per sandbox | ~105 MB (PSS ~32 MB) |
| RSS of `main` | 180 to 209 MB |
| RSS of all processes (max.) | 1.64 GB |
| Live sandboxes (max.) | 17 to 19 |
| Available RAM (minimum) | **257 MB** of 3.8 GB |
| Swap used (max.) | **1.89 GB of 2 GB** |

### 4.3 Sandbox pool (the cause of the drop with many sites)

| | 3 sites (ramp) | 9 sites (closed) |
|---|---|---|
| Served per 15 s | 1487 · 1542 · 2170 (99 to 145 req/s) | 1723 → then **908 · 1072** (61 to 71 req/s) |
| Cold starts per 15 s | 6 in total (only at the start) | 34 · 15 · 27 |
| Evictions per 15 s | 0 | 36 · 16 · 24 |
| Refusals per 15 s | 0 | 548 · 1885 |
| Average cold start | 128 → 476 ms | 557 → **2052 ms** |

- With 3 sites, the pool fills once (12 sandboxes) and stays stable.
- With 9 active sites, the pool **evicts and recreates sandboxes non-stop** and throughput drops by half after the first peak. Session totals: **191 cold starts and 171 evictions**.
- The ~2 s cold start under load comes from **memory pressure (swap almost full) and CPU contention** with `main`.
- **Inconsistency:** the pool reached **19 live sandboxes with `maxWarm = 10`**. Either the limit is not being applied as expected, or sandboxes in use are not counted.

### 4.4 Thermal, power and network

- Thermal: `status 0` the whole time, **no throttling**; maximum battery temperature 38 °C.
- The device stayed **charging**; battery consumption was not measured in a useful way (0.23 h unplugged).
- Network: cellular in 195 samples, 5 samples `notValidated`, 1 drop without validation; **0 signaling reconnections**.

---

## 5. Identified bottlenecks

1. **`main` CPU (few sites):** ~3 to 4 ms per request, ~4 cores occupied at 100 req/s. It is the hardware ceiling for this scenario.
2. **Sandbox pool and memory (many sites):** evictions and cold starts of up to ~2 s drop throughput by ~40%.
3. **Queue of 117:** protects the node correctly; above the peak it refuses instead of degrading.
4. **External limit of ~160 req/s (hypothesis):** the same number of errors (799) on different routes suggests a limit in the relay or in the 4 connections, not in the node.
5. **Phone bandwidth:** limits large responses (`/big`) to ~1 to 2 req/s.
6. **4G network with VPN:** jitter and base latency (~150 ms); explains the isolated high p95 values.

---

## 6. Capacity per scenario (tested device)

| Case | Sustained | Peak | Per day (continuous) | Per day (20 to 30% average) |
|---|---|---|---|---|
| Few hot sites (≤ 3), light route | ~100 req/s | ~145 req/s | ~8.6 M | 1.7 to 2.6 M |
| Simple database write | ~70 to 100 req/s | ~100 req/s | ~6 to 8.6 M | 1.2 to 2.6 M |
| Many sites (~9) | ~55 to 65 req/s | ~105 req/s | ~4.8 to 5.6 M | 1.0 to 1.7 M |
| **Overall (mixed)** | **~60 req/s** | **~100 req/s** | **~5.2 M** | **~1.0 to 1.6 M** |
| Large response (`/big`, 256 KB) | 1 to 2 req/s | — | — | limited by bandwidth |

> "Overall capacity: ~60 req/s sustained with a peak of ~100 req/s, which comes to about 1 to 2 million requests/day in normal use."

---

## 7. Projection for 2026 devices with 12 GB of RAM (estimate)

> **This is a projection, not a measurement.** No tests were run on these devices. The numbers below are a proportional model to guide decisions; validate with a real test before reporting as capacity.

### 7.1 Method

```
new_capacity ≈ SDM710_capacity × CPU_factor × efficiency
```

- **CPU factor:** ratio of multi-core performance on Geekbench 6 relative to the SDM710 (~430 single-core / ~1,320 to 1,376 multi-core).
  - **2026 mid-range (reference: Snapdragon 6 Gen 3, ~1,015 / ~2,828):** factor **~2.1**.
  - **2026 flagship (reference: Snapdragon 8 Elite Gen 5, ~3,600 to 3,830 / ~10,200 to 12,200 on real and reference devices):** factor **~8**.
- **Efficiency** (loss between benchmark performance and real service throughput): **0.7** on the mid-range and **0.5** on the flagship. Reasons: sustained load lowers the clock (top-tier chips heat up more), part of the cost per request does not scale with CPU alone (serialization, Binder, network) and there are external limits (relay, bandwidth).
- **12 GB of RAM (≈3.2× the 3.8 GB of the tested device):** `maxWarm` can go from 10 to ~30 sandboxes (~3.2 GB of RSS at ~105 MB each) without filling the swap. This **eliminates the constant swapping of sandboxes up to ~30 sites active at the same time**, so the "many sites" scenario converges to the "few sites" scenario.

### 7.2 Projection result

| Scenario (req/s) | **SDM710 / 4 GB (measured)** | 2026 mid-range / 12 GB (~2×) | 2026 flagship / 12 GB (~8×) |
|---|---|---|---|
| Few sites, sustained | ~100 | ~150 | ~400 |
| Few sites, peak | ~145 | ~210 | ~550 |
| Many sites (up to ~30 active), sustained | 55 to 65 | ~120 to 150 | ~300 to 400 |
| **Overall, sustained** | **~60** | **~100 to 120** | **~250 to 350** |
| **Overall, peak** | **~100** | **~180 to 220** | **~400 to 550** |
| Viable `maxWarm` | 10 (poorly sustained) | ~25 to 30 | ~30 |

### 7.3 Requests per day (overall scenario)

| Device | Overall sustained | Continuous 24 h | 20 to 30% average |
|---|---|---|---|
| SDM710 / 4 GB (measured) | ~60 req/s | ~5.2 M | **1.0 to 1.6 M** |
| 2026 mid-range / 12 GB (projection) | ~110 req/s | ~9.5 M | **1.9 to 2.9 M** |
| 2026 flagship / 12 GB (projection) | ~300 req/s | ~25.9 M | **5.2 to 7.8 M** |

### 7.4 Conditions for the projection to hold

1. **The ~160 req/s limit observed in the ramp must be removed or explained.** If it is a limit of the relay or of the WebSocket connections, **any device gets stuck on it**, no matter how fast. This applies mainly to the flagship column.
2. The network must keep up: stable 5G or Wi-Fi. On 4G with VPN, p95 already fluctuates today.
3. The cost per request in `main` must stay at ~3 to 4 ms of CPU. Heavy routes (large writes, CPU in Lua) reduce all the numbers.
4. Thermals under continuous load are the biggest risk of a drop on the flagship; only a soak test shows the sustained clock.

### Benchmark reference sources

- Snapdragon 710 (Geekbench 6, ~431 / ~1,320): https://nanoreview.net/ru/soc/qualcomm-snapdragon-710
- Snapdragon 6 Gen 3 (Geekbench 6, 1,015 / 2,828): https://gadgets.beebom.com/guides/snapdragon-6-gen-3-benchmark-specs
- Snapdragon 8 Elite Gen 5 (Geekbench 6, 3,832 / 12,208): https://www.tomsguide.com/au/phones/android-phones/snapdragon-8-elite-gen-5-benchmarks-apples-a19-pro-meets-its-match
- Snapdragon 8 Elite Gen 5 on a device (3,588 / 10,207): https://gadgets.beebom.com/guides/snapdragon-8-elite-gen-5-benchmark-specs



## 8. Source files

| File | Content |
|---|---|
| `vagalun_lab_motorola_motorola_one_fusion_completo_20261118_230131.json` | Full node export (samples, requests, pool, thermal) |
| `ultimocomprevagalun.json` | Previous node export (first session) |
| `vagalun-lab-motorola_motorola_one_fusion-checkpoint.json` | Node checkpoint (pool, cold starts, evictions, CPU per process) |