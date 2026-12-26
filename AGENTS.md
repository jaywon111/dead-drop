# Dead-Drop for judges

Live demo: https://dead-drop-delta.vercel.app
Repo: https://github.com/jaywon111/dead-drop

One command demo:

    cd web && npm install && npm run dev

No env vars or secrets needed. Defaults point at deployed Stellar
testnet vaults in README.md and deployment.json. Demo wallet auto
funds from Friendbot. Testnet only, never real funds.

Tests: contracts/escrow cargo test (19), cli npm test (8),
relayer npm test (19), web npm run build.

Logic simple: delivery window starts at payment. Seller marks
delivered inside it, buyer check window then release or refund if
fake, silence auto pays via encrypted watcher registration (v10). Refund locked before delivery deadline if
unmarked, opens if seller misses it. No arbitrator. One message.
Honest limits are in README.md under Honest limits and future.
USDC full flow live v7, mark delivered check window live.
Freighter round trip untested in our environment. Amount and timing
stay public. Pseudonymity, not anonymity.
