<div align="center">

# Vagalun

**Open-source, decentralized CDN network built on Solana and based on mobile devices.**

![status](https://img.shields.io/badge/status-MVP%20%2F%20devnet-b30000?style=flat-square)
![android](https://img.shields.io/badge/Android-Kotlin-8b0000?style=flat-square)
![node](https://img.shields.io/badge/Services-Node.js-d62828?style=flat-square)
![solana](https://img.shields.io/badge/Solana-devnet-a30000?style=flat-square)
![lua](https://img.shields.io/badge/Backend-Lua-660708?style=flat-square)
![license](https://img.shields.io/badge/license-MIT-4c0505?style=flat-square)

</div>

---

Vagalun is an **open-source, decentralized CDN network built on Solana and based on mobile devices**. The goal of this repository is that **anyone can replicate it**: spin up your own gateway, your own signaling and your own nodes, and operate your own network.

It delivers video and websites through a network of partner nodes backed by gateways, and **pays each node for the bandwidth it actually delivered**. Whoever publishes pays only for what is watched, and whoever lends their device or server gets paid for what they delivered. The visitor fetches the video directly from the nodes over WebRTC, so the traffic does not go through the bandwidth of a central server.


| Piece | What it does |
|---|---|
| **Player** (`player/`) | Embeddable in any website. Adaptive HLS, progressive fallback, multiple sources (CDN, gateways, P2P nodes), ads and reporting. |
| **P2P + CDN delivery** (`sever/gateway/`) | Serves over HTTP and points the browser to the nodes that have the file. On-demand edge cache. |
| **Pay-per-use** (`sever/receipts/`, `sever/hosting/`) | The player signs receipts for what it received. Each accepted batch debits the site owner and credits the node that delivered. |
| **Multi-gateway** (`gwDirectory.js`) | Gateways discover each other, with no central discovery server. |
| **Lua backend** (`node lua/`, `functions.js`) | Sites run `/api/*` on compute nodes, with signed, sandboxed Lua code. |
| **Nodes** (`app/`, `node pc (####)/`, `node lua/`) | Android app (delivery), PC node (signaling, STUN/TURN, dashboard) and Android Lua node. |
| **Hosting** (`sever/hosting/`) | Dashboard, plans, USD balance, ZIP deploy, top-up via Solana, Pix or Stripe. |
| **Moderation** (`reports.js`, `scanner.js`) | Reports, quarantine, hash blocking and evidence package. |

## Player

- One tag to embed. Adaptive HLS and progressive fallback via `Range`.
- **Multi-source:** CDN, gateways and P2P nodes. If one source fails, it falls back to the next.
- **Report** directly from the menu.
- Build: `cd player && npm run build` generates ES, UMD and IIFE in `player/dist/`.

## Payment and P2P distribution

1. The visitor opens a page with the player. The gateway issues a **ticket** limited to the file size and to the nodes that hold it.
2. The browser fetches the video **directly from the nodes** over WebRTC.
3. The player signs **receipts** for what it received and sends them in batches.
4. Each accepted batch **debits the site owner's balance** and **credits 70% to the node that delivered**.
5. The credit goes to the node owner's **Solana wallet**.

**Reference price:** US$ 0.30 per 1,000 minutes watched, per viewer.

**Anti-abuse:** since the money always comes out of the site owner's balance, forging receipts for yourself is a loss.

## CDN and multi-gateway

- **On-demand edge cache:** if visitors from a region request the same file and the closest node is far away, the gateway copies the file to an online node in that region and later cleans up unused replicas.
- **Multiple gateways:** each one keeps a short list of the others and passes it along. A new gateway introduces itself and the other one confirms that it controls the URL. The client **never trusts the content** of a gateway and verifies everything, so a fake gateway can only be slow or go unavailable.
- **Registry synchronized** across replicas, with backup to nodes.

## Lua backend

Any website can have `/api/*` functions in Lua running on nodes of the network.

- The gateway **signs** every deploy and every call. The node only runs what came from an authorized gateway.
- Each client runs in an **isolated Android process**, with limits on instructions, memory and time, and with its own SQLite in another process.

## Solana

Solana has two roles in the project.

### Payment and wallet identity

- **Balance top-up in SOL.** The dashboard generates a payment with a *reference key*. The billing worker checks on the network, via RPC, whether a confirmed transaction arrived with the right amount to the platform's wallet.
- **Wallet inside the app.** The Android app derives the node's wallet and uses it as its payment identity.

### On-chain program

The program is **deployed on devnet**. It covers:

| Module | What it does |
|---|---|
| **Site registry** One account per domain with `owner`, `manifest hash` and a strictly increasing `version`. Any client can check directly on the chain, with no central DNS. The gateway already knows how to query this, with `SITE_CHAIN_MODE=optional|required`. |
| **Per-epoch payment** The weekly job consolidates the nodes' credits into a **Merkle tree**, publishes the root on-chain, and each node withdraws with its proof.
| **Storage marketplace** Accounts to pay whoever stores files. Out of the current focus. 



## Lua node capacity (measured)

Load test on a Snapdragon 710, 4 GB of RAM, Android 11, 4G with VPN, with requests going through the relay, as the real gateway does.

| Scenario (light routes) | Sustained (p95 ≤ 1 s) | Peak |
|---|---|---|
| Few hot sites (≤ 3) | ~100 req/s | ~145 req/s |
| Many sites at the same time (~9) | ~55 to 65 req/s | ~105 req/s |
| **Overall (mixed)** | **~60 req/s** | **~100 req/s** |

- In normal use, this comes to **about 1 to 2 million requests per day on a 2019 phone**.
- Above the peak, the node **refuses the excess** instead of degrading: no errors or timeouts in the saturation test.
- No thermal throttling during the session.
- **Projection (estimate, not measured):** a 2026 mid-range device with 12 GB, ~100 to 120 req/s overall; a 2026 flagship, ~250 to 350 req/s. The projection depends on removing the ~160 req/s limit seen in the relay.


## Security and moderation

- **Intact content:** the site manifest is signed and verified before being served.
- **Encrypted content on the nodes:** a node stores fragments that it cannot read on its own.
- **Reports:** automatic quarantine with 3 distinct reporters for serious reasons, analysis by hash and by external provider, permanent blocklist.


## Repository map

```
player/                   Embeddable player (Vite)
app/                      Android app (node): shards, WebRTC, wallet, i18n
node lua/                 Android Lua backend node (Functions Lab)
node pc (####)/           PC node: signaling, STUN/TURN, dashboard
solana progran/           Anchor program (not yet deployed)
sever/                    Backend (the name is a typo of "server")
├── server.js             Signaling / network directory
├── gateway/              HTTP gateway, P2P, multi-gateway, Functions, moderation
├── hosting/              Dashboard, plans, payments, site deploy
├── receipts/             Receipts, ledger, pricing
├── chain/                On-chain registry reading
└── points.js, epochJob.js, merkle.js   Credits and per-epoch payment
vagalun-node.js           Seed node in Node.js, for testing without a phone
```


## Quick test (Docker)


**You need:** Docker installed (with `docker compose`) and about 4 GB of free disk space.

**1. Enter the project folder**
```bash
cd vagalun
```

**2. Bring up the test network** 
```bash
docker compose -f docker/compose.yml up -d --build
```

**3. Run the automatic test**
```bash
docker compose -f docker/compose.yml run --rm -T smoke
```
If everything goes well, the last line is:
```
TUDO OK
```

**4. See the example site responding**

The test already published an example site with a small Lua backend. Ask it for a response:
```bash
curl -H "Host: lab.localhost" http://127.0.0.1:8788/api/ping
```
Expected response (the Lua backend answered):
```
{"pong":true,"method":"GET","path":"/api/ping"}
```

Now ask it to count. Each call writes to the node's database:
```bash
curl -X POST -H "Host: lab.localhost" http://127.0.0.1:8788/api/count
curl -X POST -H "Host: lab.localhost" http://127.0.0.1:8788/api/count
```
Expected response: the number goes up from one call to the next, for example:
```
{"n":3}
{"n":4}
```

**5. When you're done**
```bash
docker compose -f docker/compose.yml down        # shuts down and keeps the data
docker compose -f docker/compose.yml down -v     # shuts down and deletes everything
```

**What each result proves**

| You saw | It means that |
|---|---|
| `TUDO OK` | All the pieces of the network came up and can see each other. |
| `pong` | The site was published and the Lua code ran on a node. |
| `n` going up | The node's database is writing. |


## Running locally

Prerequisites: Node.js 18+, JDK 17 and Android Studio (app), Rust + Anchor (Solana program).

```bash
cd sever && npm install && npm start                 # signaling
cd sever && npm run gateway                          # gateway
cd sever/hosting && cp .env.example .env && npm install && npm start   # hosting
NODE_ID=seed-1 PORT=9500 SIGNALING_URL=ws://127.0.0.1:8787 \
GATEWAY_ADMIN_URL=http://127.0.0.1:8788 node vagalun-node.js          # seed node
```

## License

[MIT](LICENSE). You can use, copy, modify and distribute, including commercially.