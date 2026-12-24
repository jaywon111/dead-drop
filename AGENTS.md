# Dead-Drop for judges

Live demo: https://dead-drop-delta.vercel.app
Repo: https://github.com/jaywon111/dead-drop

One command demo:

    cd web && npm install && npm run dev

No env vars or secrets needed. Defaults point at deployed Stellar
testnet vaults in README.md and deployment.json. Demo wallet auto
funds from Friendbot. Testnet only, never real funds.

Tests: contracts/escrow cargo test (15), cli npm test (8),
relayer npm test (18), web npm run build.

Logic simple: window starts at payment. Buyer releases after
delivery or refunds before deadline. Silence auto pays seller at
deadline. No dispute, no arbitrator. One message both links.
Honest limits are in README.md under Honest limits and future.
USDC vault deployed, full USDC pay and claim not exercised live.
Freighter round trip untested in our environment. Amount and timing
stay public. Pseudonymity, not anonymity.
