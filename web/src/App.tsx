import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';

const DropScene = lazy(() => import('./components/DropScene'));
import QRCode from 'qrcode';
import type { Keypair } from '@stellar/stellar-sdk';
import {
  ESCROW_CONTRACT_ID,
  IS_DEMO_MODE,
  assetForEscrow,
  escrowForAsset,
  expertTxUrl,
  labTxUrl,
  type AssetCode,
} from './lib/config';
import {
  claimInvoice,
  connectExternalWallet,
  createInvoiceOnChain,
  decodeW,
  demoInvoiceId,
  demoSigner,
  deployOwnVault,
  fetchInvoice,
  deriveW,
  describeError,
  fetchBalances,
  findPaymentProof,
  fromStroops,
  fundWithFriendbot,
  latestLedger,
  loadOrCreateDemoWallet,
  payInvoice,
  proofByTxHash,
  refundInvoice,
  resetDemoWallet,
  sacId,
  sha256Hex,
  toStroops,
  type Balances,
  type ProofHit,
  type Signer,
  type TxProof,
} from './lib/stellar';

/* ---------------------------------------------------------------- types */

type Mode = 'create' | 'pay' | 'claim';
type SignerMode = 'demo' | 'external';

interface Invoice {
  id: string;
  w: string;
  amount: string;
  asset: AssetCode;
  note: string;
  commitment: string;
  contractId: string;
  createdAt: number;
  expiresAt: number;
  demo: boolean;
  createTx?: string;
}

const INVOICES_KEY = 'dead-drop:invoices';

function loadInvoices(): Invoice[] {
  try {
    const raw = localStorage.getItem(INVOICES_KEY);
    return raw ? (JSON.parse(raw) as Invoice[]) : [];
  } catch {
    return [];
  }
}

const WORDS = [
  'velvet', 'harbor', 'cipher', 'meadow', 'orbit', 'quartz', 'sable', 'timber',
  'umbra', 'vector', 'willow', 'yonder', 'zephyr', 'anchor', 'basalt', 'cobalt',
];
function suggestReleaseCode(): string {
  const pick = () => WORDS[Math.floor(Math.random() * WORDS.length)];
  return `${pick()}-${pick()}-${pick()}-${Math.floor(1000 + Math.random() * 9000)}`;
}

const short = (s: string, n = 10) => (s.length > n * 2 + 1 ? `${s.slice(0, n)}…${s.slice(-n)}` : s);

/* ------------------------------------------------------------- fragments */

function CopyBtn({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    setCopied(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1600);
  };
  return (
    <button type="button" className={`copy-btn${copied ? ' copied' : ''}`} onClick={copy}>
      {copied ? 'Copied' : label}
    </button>
  );
}

function ReceiptRow({
  k, v, copy, big, accent, delay = 0, children,
}: {
  k: string; v?: string; copy?: string; big?: boolean; accent?: boolean; delay?: number;
  children?: React.ReactNode;
}) {
  return (
    <div className="receipt-row" style={{ animationDelay: `${delay}ms` }}>
      <div className="k"><span>{k}</span>{copy && <CopyBtn text={copy} />}</div>
      {v && <div className={`v${big ? ' big' : ''}${accent ? ' accent' : ''}`}>{v}</div>}
      {children}
    </div>
  );
}

function BearerWarning({ context }: { context: 'create' | 'claim' }) {
  return (
    <div className="bearer" role="note">
      <span className="bearer-mark" aria-hidden="true" />
      <p>
        <strong>{context === 'create' ? 'Put this code in your delivery.' : 'Entering the code pays the seller.'}</strong>{' '}
        {context === 'create'
          ? 'When the buyer sees it, money releases to you automatically. Nobody can divert it. Payout only goes to the committed seller address. But do not share it before you deliver, or payment releases early.'
          : 'The money always goes to the seller who created the invoice, never to whoever types the code. Only enter it once you have received the delivery. it cannot be undone.'}
      </p>
    </div>
  );
}

function KineticWord({ word, outline }: { word: string; outline?: boolean }) {
  return (
    <span className={`kword${outline ? ' drop' : ''}`} aria-hidden="true">
      {word.split('').map((ch, i) => (
        <span className="kmask" key={i}><span className="kchar">{ch}</span></span>
      ))}
    </span>
  );
}

function SignerPicker({
  mode, setMode, external, onConnect, connecting,
}: {
  mode: SignerMode; setMode: (m: SignerMode) => void;
  external: Signer | null; onConnect: () => void; connecting: boolean;
}) {
  return (
    <div className="field">
      <label>Pay / sign with</label>
      <div className="seg" role="tablist" aria-label="Wallet">
        <button type="button" className={mode === 'demo' ? 'active' : ''} onClick={() => setMode('demo')}>
          Testnet demo wallet
        </button>
        <button type="button" className={mode === 'external' ? 'active' : ''} onClick={() => setMode('external')}>
          {external ? external.label : 'My wallet'}
        </button>
      </div>
      {mode === 'external' && !external && (
        <button type="button" className="btn btn-block" onClick={onConnect} disabled={connecting}>
          {connecting ? <><span className="spin" /> Connecting</> : 'Connect wallet'}
        </button>
      )}
      {mode === 'external' && external && (
        <p className="hint">Connected: <span style={{ fontFamily: 'var(--mono)', fontSize: 12 }}>{short(external.address, 12)}</span>. set it to the test network.</p>
      )}
      {mode === 'demo' && (
        <p className="hint demo-warn">
          <strong>Practice wallet. test money only.</strong> Anyone with this device can use it. Never send it real money.
        </p>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ app */

export default function App() {
  const [mode, setMode] = useState<Mode>('create');
  const [ledger, setLedger] = useState<number | null>(null);
  const [ledgerLive, setLedgerLive] = useState(false);

  /* wallet */
  const [demoKp, setDemoKp] = useState<Keypair>(() => loadOrCreateDemoWallet());
  const [balances, setBalances] = useState<Balances>({ xlm: null, usdc: null });
  const [balanceBusy, setBalanceBusy] = useState(false);
  const [fundBusy, setFundBusy] = useState(false);
  const [walletMsg, setWalletMsg] = useState<string | null>(null);
  const [signerMode, setSignerMode] = useState<SignerMode>('demo');
  const [external, setExternal] = useState<Signer | null>(null);
  const [connecting, setConnecting] = useState(false);

  /* create */
  const [cAmount, setCAmount] = useState('25');
  const [cAsset, setCAsset] = useState<AssetCode>('XLM');
  const [cNote, setCNote] = useState('');
  const [cMinutes, setCMinutes] = useState('4320');
  const [cPass, setCPass] = useState(() => suggestReleaseCode());
  const [showPass, setShowPass] = useState(false);
  const [receiptCode, setReceiptCode] = useState<string | null>(null);
  const [showReceiptCode, setShowReceiptCode] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<Invoice | null>(null);
  const [qr, setQr] = useState<string | null>(null);

  /* pay */
  const [pW, setPW] = useState('');
  const [pAmount, setPAmount] = useState('');
  const [pAsset, setPAsset] = useState<AssetCode>('XLM');
  const [paying, setPaying] = useState(false);
  const [payError, setPayError] = useState<string | null>(null);
  const [payResult, setPayResult] = useState<{ hash: string; ledger?: number } | null>(null);

  /* claim */
  const [clId, setClId] = useState('');
  const [clSeller, setClSeller] = useState('');
  const [clVault, setClVault] = useState('');
  const [useOwnVault, setUseOwnVault] = useState(false);
  const [ownVaults, setOwnVaults] = useState<Record<string,string>>(() => {
    try { return JSON.parse(localStorage.getItem('dead-drop:own-vaults') ?? '{}'); } catch { return {}; }
  });
  const [vaultBusy, setVaultBusy] = useState(false);
  const [clPass, setClPass] = useState('');
  const [clAsset, setClAsset] = useState<AssetCode>('XLM');
  const [claimBusy, setClaimBusy] = useState<'claim' | 'refund' | null>(null);
  const [claimError, setClaimError] = useState<string | null>(null);
  const [claimResult, setClaimResult] = useState<{ hash: string; action: string } | null>(null);

  /* proof */
  const [prId, setPrId] = useState('');
  const [prAsset, setPrAsset] = useState<AssetCode>('XLM');
  const [prHash, setPrHash] = useState('');
  const [proofBusy, setProofBusy] = useState(false);
  const [proofError, setProofError] = useState<string | null>(null);
  const [hits, setHits] = useState<ProofHit[] | null>(null);
  const [scanInfo, setScanInfo] = useState<{ from: number; latest: number } | null>(null);
  const [txProof, setTxProof] = useState<TxProof | null>(null);

  const [invoices, setInvoices] = useState<Invoice[]>(() => loadInvoices());

  /* ledger beacon */
  useEffect(() => {
    let stop = false;
    const tick = async () => {
      try {
        const seq = await latestLedger();
        if (!stop) { setLedger(seq); setLedgerLive(true); }
      } catch {
        if (!stop) setLedgerLive(false);
      }
    };
    tick();
    const t = window.setInterval(tick, 6000);
    return () => { stop = true; window.clearInterval(t); };
  }, []);

  /* motion: Lenis + GSAP, lazy, one ticker, skipped for reduced motion.
     Content is visible by default; JS only animates from-states. */
  useEffect(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let dead = false;
    let teardown: (() => void) | undefined;
    (async () => {
      try {
        const [{ default: gsap }, { ScrollTrigger }, { default: Lenis }] = await Promise.all([
          import('gsap'), import('gsap/ScrollTrigger'), import('lenis'),
        ]);
        if (dead) return;
        gsap.registerPlugin(ScrollTrigger);
        const lenis = new Lenis({ duration: 1.12, smoothWheel: true });
        lenis.on('scroll', ScrollTrigger.update);
        const tick = (t: number) => lenis.raf(t * 1000);
        gsap.ticker.add(tick);
        gsap.ticker.lagSmoothing(0);
        const ctx = gsap.context(() => {
          gsap.from('.kchar', { yPercent: 112, duration: 1.05, ease: 'expo.out', stagger: 0.045, delay: 0.05 });
          gsap.from('.masthead .lede, .masthead-meta, .live-strip', {
            y: 26, opacity: 0, duration: 0.9, ease: 'power3.out', stagger: 0.09, delay: 0.35,
          });
          gsap.to('.masthead h1', {
            xPercent: -2.2, ease: 'none',
            scrollTrigger: { trigger: '.masthead', start: 'top top', end: 'bottom top', scrub: 0.7 },
          });
          gsap.utils.toArray<HTMLElement>('[data-reveal]').forEach((el) => {
            gsap.from(el, {
              y: 34, opacity: 0, duration: 0.85, ease: 'power3.out',
              scrollTrigger: { trigger: el, start: 'top 88%', once: true },
            });
          });
          gsap.utils.toArray<HTMLElement>('.rule-draw').forEach((el) => {
            gsap.from(el, {
              scaleX: 0, transformOrigin: 'left center', duration: 1.1, ease: 'expo.out',
              scrollTrigger: { trigger: el, start: 'top 92%', once: true },
            });
          });
          gsap.from('.manifesto .mline-inner', {
            yPercent: 112, duration: 1, ease: 'expo.out', stagger: 0.12,
            scrollTrigger: { trigger: '.manifesto', start: 'top 78%', once: true },
          });
        });
        teardown = () => { ctx.revert(); gsap.ticker.remove(tick); lenis.destroy(); };
        if (dead) teardown();
      } catch { /* native scroll, static page. fully usable */ }
    })();
    return () => { dead = true; teardown?.(); };
  }, []);

  const refreshBalances = useCallback(async (addr: string) => {
    setBalanceBusy(true);
    try {
      setBalances(await fetchBalances(addr));
    } catch (e) {
      setWalletMsg('Balance check unavailable. network unreachable. Hit Refresh to retry.');
    } finally {
      setBalanceBusy(false);
    }
  }, []);

  useEffect(() => { refreshBalances(demoKp.publicKey()); }, [demoKp, refreshBalances]);

  /* URL params -> PAY */
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const w = q.get('w');
    if (w) {
      setPW(w);
      setMode('pay');
      const a = q.get('asset');
      if (a === 'USDC' || a === 'XLM') { setPAsset(a); setPrAsset(a); }
      try {
        const d = decodeW(w);
        setClId(d.invoiceId.toString());
        setClVault(d.contractId);
        setPrId(d.invoiceId.toString());
      } catch { /* invalid W shows inline in PAY */ }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const shareUrl = useMemo(() => {
    if (!receipt) return '';
    const u = new URL(window.location.href);
    u.search = '';
    u.hash = '';
    u.searchParams.set('w', receipt.w);
    u.searchParams.set('asset', receipt.asset);
    return u.toString();
  }, [receipt]);

  useEffect(() => {
    if (!shareUrl) { setQr(null); return; }
    QRCode.toDataURL(shareUrl, { width: 336, margin: 1, color: { dark: '#09090B', light: '#FFFFFF' } })
      .then(setQr)
      .catch(() => setQr(null));
  }, [shareUrl]);

  const connectExternal = useCallback(async () => {
    setConnecting(true);
    setWalletMsg(null);
    try {
      const s = await connectExternalWallet();
      setExternal(s);
      setSignerMode('external');
    } catch (e) {
      setWalletMsg(describeError(e));
    } finally {
      setConnecting(false);
    }
  }, []);

  const getSigner = useCallback(async (): Promise<Signer> => {
    if (signerMode === 'demo') return demoSigner(demoKp);
    if (external) return external;
    const s = await connectExternalWallet();
    setExternal(s);
    return s;
  }, [signerMode, demoKp, external]);

  const saveInvoice = (inv: Invoice) => {
    setInvoices((prev) => {
      const next = [inv, ...prev.filter((i) => i.id !== inv.id || i.w !== inv.w)].slice(0, 24);
      localStorage.setItem(INVOICES_KEY, JSON.stringify(next));
      return next;
    });
  };

  /* ------------------------------------------------------------ create */
  const onCreate = async () => {
    setCreateError(null);
    setCreating(true);
    try {
      toStroops(cAmount); // validate
      const minutes = Number(cMinutes);
      if (!Number.isFinite(minutes) || minutes < 10 || minutes > 43200) throw new Error('Refund deadline must be between 10 minutes and 30 days.');
      if (cPass.length < 8) throw new Error('Release code must be at least 8 characters.');
      const { hex, bytes } = await sha256Hex(cPass);

      let invoiceId: bigint;
      let createTx: string | undefined;
      // One escrow instance per asset: the W... must encode the vault for
      // THIS asset, or payments land in the wrong contract.
      let vaultId = useOwnVault ? (ownVaults[cAsset] ?? null) : escrowForAsset(cAsset);
      if (useOwnVault && !vaultId) throw new Error('Deploy your own vault first, or switch to shared vault.');
      if (IS_DEMO_MODE) {
        invoiceId = demoInvoiceId();
        vaultId = ESCROW_CONTRACT_ID;
      } else {
        if (!vaultId) throw new Error(`No ${cAsset} escrow instance is configured.`);
        const signer = await getSigner();
        const res = await createInvoiceOnChain({
          signer, amount: cAmount, asset: cAsset, commitment: bytes,
          timelockSecs: Math.round(minutes * 60),
          vaultId: vaultId ?? undefined,
        });
        invoiceId = res.invoiceId;
        createTx = res.hash;
        vaultId = res.contractId;
      }
      const w = deriveW(vaultId, invoiceId);
      const now = Date.now();
      const inv: Invoice = {
        id: invoiceId.toString(), w, amount: cAmount, asset: cAsset,
        note: cNote.trim(), commitment: hex, contractId: vaultId,
        createdAt: now, expiresAt: now + minutes * 60_000,
        demo: IS_DEMO_MODE, createTx,
      };
      setReceipt(inv);
      setReceiptCode(cPass);
      setShowReceiptCode(false);
      setShowPass(false);
      setCPass(suggestReleaseCode());
      saveInvoice(inv);
      setPW(w); setPAmount(cAmount); setPAsset(cAsset);
      setClId(inv.id); setClAsset(cAsset); setClVault(inv.contractId); setPrId(inv.id); setPrAsset(cAsset);
    } catch (e) {
      setCreateError(describeError(e));
    } finally {
      setCreating(false);
    }
  };

  /* --------------------------------------------------------------- pay */
  const decodedPay = useMemo(() => {
    if (!pW.trim()) return null;
    try {
      return { ok: true as const, ...decodeW(pW) };
    } catch (e) {
      return { ok: false as const, error: describeError(e) };
    }
  }, [pW]);

  /* The W... itself says which vault (hence which asset) it belongs to.
     Sync the selectors so the user can't pay the wrong asset into it;
     payInvoice() re-checks before submitting regardless. */
  useEffect(() => {
    if (decodedPay?.ok) {
      const vaultAsset = assetForEscrow(decodedPay.contractId);
      if (vaultAsset) {
        setPAsset(vaultAsset);
        setClAsset(vaultAsset);
        setPrAsset(vaultAsset);
      }
      setClId(decodedPay.invoiceId.toString());
      setClVault(decodedPay.contractId);
      setPrId(decodedPay.invoiceId.toString());
      fetchInvoice(decodedPay.contractId, decodedPay.invoiceId)
        .then((inv) => setPAmount(fromStroops(inv.amountStroops)))
        .catch(() => { /* amount stays manual if read fails */ });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [decodedPay?.ok ? decodedPay.w : '']);

  const onPay = async () => {
    setPayError(null);
    setPayResult(null);
    setPaying(true);
    try {
      if (!decodedPay?.ok) throw new Error(decodedPay?.error ?? 'Paste the payment address from the seller first.');
      toStroops(pAmount);
      if (signerMode === 'demo') {
        const bal = pAsset === 'XLM' ? balances.xlm : balances.usdc;
        if (bal === null) {
          throw new Error(
            pAsset === 'XLM'
              ? 'Practice wallet has no test money yet. Tap “Get free test money” in the wallet panel.'
              : 'Practice wallet has no test USDC. Pay in XLM or use your own wallet.',
          );
        }
        if (toStroops(pAmount) > toStroops(bal)) {
          throw new Error(`Not enough test money: you have ${bal} ${pAsset}, need ${pAmount} ${pAsset}.`);
        }
      }
      const signer = await getSigner();
      const res = await payInvoice({ signer, w: pW, amount: pAmount, asset: pAsset });
      setPayResult(res);
      setPrHash(res.hash);
      setPrId(decodedPay.invoiceId.toString());
      setPrAsset(pAsset);
      refreshBalances(demoKp.publicKey());
    } catch (e) {
      setPayError(describeError(e));
    } finally {
      setPaying(false);
    }
  };

  /* ------------------------------------------------------------- claim */
  const onClaim = async (action: 'claim' | 'refund') => {
    setClaimError(null);
    setClaimResult(null);
    setClaimBusy(action);
    try {
      if (!/^\d+$/.test(clId.trim())) throw new Error('Invoice number must be a whole number.');
      const invoiceId = BigInt(clId.trim());
      if (action === 'claim' && !clPass) throw new Error('Enter the release code from the delivery.');
      const signer = await getSigner();
      if (action === 'claim' && !clSeller.trim()) throw new Error('Enter the seller payout address from the delivery. Only the buyer who paid can release.');
      const sellerAddress = clSeller.trim();
      const vaultId = clVault.trim() || undefined;
      const res = action === 'claim'
        ? await claimInvoice({ signer, invoiceId, releaseCode: clPass, sellerAddress, asset: clAsset, vaultId })
        : await refundInvoice({ signer, invoiceId, asset: clAsset, vaultId });
      setClaimResult({ hash: res.hash, action });
      setPrHash(res.hash);
    } catch (e) {
      setClaimError(describeError(e));
    } finally {
      setClaimBusy(null);
    }
  };

  /* ------------------------------------------------------------- proof */
  const onProofById = async () => {
    setProofError(null); setHits(null); setTxProof(null); setProofBusy(true);
    try {
      if (!/^\d+$/.test(prId.trim())) throw new Error('Invoice number must be a whole number.');
      const res = await findPaymentProof({
        invoiceId: BigInt(prId.trim()), asset: prAsset,
        contractId: clVault.trim() || escrowForAsset(prAsset) || undefined,
      });
      setHits(res.hits);
      setScanInfo({ from: res.scannedFromLedger, latest: res.latestLedger });
    } catch (e) {
      setProofError(describeError(e));
    } finally {
      setProofBusy(false);
    }
  };

  const onProofByHash = async () => {
    setProofError(null); setHits(null); setTxProof(null); setProofBusy(true);
    try {
      setTxProof(await proofByTxHash(prHash));
    } catch (e) {
      setProofError(describeError(e));
    } finally {
      setProofBusy(false);
    }
  };

  const loadInvoice = (inv: Invoice) => {
    setReceipt(inv);
    setPW(inv.w); setPAmount(inv.amount); setPAsset(inv.asset);
    setClId(inv.id); setClAsset(inv.asset); setClVault(inv.contractId); setPrId(inv.id); setPrAsset(inv.asset);
    setMode('pay');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const signerPicker = (
    <SignerPicker mode={signerMode} setMode={setSignerMode} external={external}
      onConnect={connectExternal} connecting={connecting} />
  );

  /* -------------------------------------------------------------- render */
  return (
    <div className="shell">
      <div className="topbar">
        <span>Dead-Drop · test money only</span>
        <span className="beacon" aria-live="polite">
          <span className={`beacon-dot${ledgerLive ? ' live' : ''}`} />
          {ledgerLive && ledger !== null
            ? <>Network block <span className="ledger-no">{ledger.toLocaleString()}</span></>
            : 'Network unreachable. retry'}
        </span>
        <span>One payment address per invoice</span>
      </div>

      <header className="masthead">
        <Suspense fallback={<div className="drop-scene" aria-hidden="true" />}>
          <DropScene />
        </Suspense>
        <div className="masthead-fg">
        <p className="masthead-kicker">Safe payment for deals between strangers</p>
        <h1 aria-label="Dead-Drop"><KineticWord word="DEAD-" /><KineticWord word="DROP" outline /></h1>
        <div className="masthead-row">
          <p className="lede">
            Money held safely until delivery. Seller creates an invoice and puts a release code in the delivery. Buyer pays, sees the code, enters it. money releases to the seller. No delivery, buyer gets refunded after the deadline.
          </p>
          <div className="masthead-meta">
            Money <b>Test only</b><br />
            Vault live <b>{short(ESCROW_CONTRACT_ID, 6)}</b><br />
            Steps <b>Create · Pay · Release</b>
          </div>
        </div>
        <div className="live-strip" role="status"><span className="verified">Live. test network</span><code>{ESCROW_CONTRACT_ID}</code><CopyBtn text={ESCROW_CONTRACT_ID} label="Copy vault address" /></div>
        </div>
      </header>

      <div className="ticker" aria-hidden="true">
        <div className="ticker-track">
          {[0, 1].map((n) => (
            <span key={n}>Create invoice&nbsp;&nbsp;-&nbsp;&nbsp;Buyer pays&nbsp;&nbsp;-&nbsp;&nbsp;Code in the delivery&nbsp;&nbsp;-&nbsp;&nbsp;Buyer enters code&nbsp;&nbsp;-&nbsp;&nbsp;Seller gets paid&nbsp;&nbsp;-&nbsp;&nbsp;No delivery, refund&nbsp;&nbsp;-&nbsp;&nbsp;</span>
          ))}
        </div>
      </div>

      <div className="grid">
        <main className="col-main">
          <nav className="tabs" aria-label="Mode">
            {([
              ['create', '', 'Create'],
              ['pay', '', 'Pay'],
              ['claim', '', 'Release'],
            ] as [Mode, string, string][]).map(([m, no, label]) => (
              <button key={m} type="button" className={`tab${mode === m ? ' active' : ''}`}
                onClick={() => setMode(m)} aria-pressed={mode === m}>
                {label}
              </button>
            ))}
          </nav>

          {mode === 'create' && (
            <section>
              <div className="section-head"><h2>Create an invoice</h2></div>
              <p className="section-sub">
                Set the amount. We made a release code for you. put it inside your
                delivery. Send the buyer the payment link. That is all.
              </p>

              <div className="field">
                <label htmlFor="c-amount">Amount</label>
                <div className="amount-wrap">
                  <input id="c-amount" inputMode="decimal" value={cAmount}
                    onChange={(e) => setCAmount(e.target.value)} placeholder="25" />
                  <select aria-label="Asset" value={cAsset} onChange={(e) => setCAsset(e.target.value as AssetCode)}>
                    <option value="XLM">XLM</option>
                    <option value="USDC">USDC</option>
                  </select>
                </div>
                {cAsset === 'USDC' && <p className="hint">Buyer needs test USDC in their wallet to pay this.</p>}
              </div>

              <div className="field-row">
                <div className="field">
                  <label htmlFor="c-note">Note (optional)</label>
                  <input id="c-note" value={cNote} onChange={(e) => setCNote(e.target.value)}
                    placeholder="For the logo job" maxLength={80} />
                </div>
                <div className="field">
                  <label htmlFor="c-minutes">Refund buyer if not released within (minutes, 10 to 43200)</label>
                  <input id="c-minutes" inputMode="numeric" value={cMinutes}
                    onChange={(e) => setCMinutes(e.target.value)} placeholder="4320" />
                  <p className="hint">10 minutes minimum, 30 days maximum. 60 = 1 hour, 1440 = 1 day, 4320 = 3 days.</p>
                </div>
              </div>

              <div className="field">
                <label htmlFor="c-pass">Your release code. put it in your delivery</label>
                <input id="c-pass" className="mono" type={showPass ? 'text' : 'password'}
                  value={cPass} onChange={(e) => setCPass(e.target.value)}
                  placeholder="At least 8 characters" autoComplete="off" />
                <p className="hint">
                  Auto generated, you can edit it. When the buyer enters this code,
                  the money releases to you. Keep it secret until delivery.
                </p>
                <div className="btn-row" style={{ marginTop: 10 }}>
                  <button type="button" className="btn btn-small"
                    onClick={() => { setCPass(suggestReleaseCode()); setShowPass(false); }}>
                    New code
                  </button>
                  <button type="button" className="btn btn-small" onClick={() => setShowPass((s) => !s)}>
                    {showPass ? 'Hide' : 'Show'}
                  </button>
                  {cPass && <CopyBtn text={cPass} label="Copy code" />}
                </div>
              </div>

              <div className="field">
                <label>Vault privacy</label>
                <div className="seg" role="tablist" aria-label="Vault">
                  <button type="button" className={!useOwnVault ? 'active' : ''} onClick={() => setUseOwnVault(false)}>
                    Shared vault (less private)
                  </button>
                  <button type="button" className={useOwnVault ? 'active' : ''} onClick={() => setUseOwnVault(true)}>
                    My own vault
                  </button>
                </div>
                <p className="hint">
                  Shared vault mixes your invoices with everyone else in one contract.
                  Your own vault keeps your deals in your contract only. Either way,
                  amount and timing stay public, and your payout address stays hidden
                  until release.
                </p>
                {useOwnVault && ownVaults[cAsset] && (
                  <p className="hint">Your {cAsset} vault: <span style={{ fontFamily: 'var(--mono)', fontSize: 12 }}>{short(ownVaults[cAsset], 10)}</span></p>
                )}
                {useOwnVault && !ownVaults[cAsset] && (
                  <button type="button" className="btn btn-block" disabled={vaultBusy}
                    onClick={async () => {
                      setVaultBusy(true); setCreateError(null);
                      try {
                        const signer = await getSigner();
                        const r = await deployOwnVault({ signer, asset: cAsset });
                        const next = { ...ownVaults, [cAsset]: r.contractId };
                        setOwnVaults(next);
                        localStorage.setItem('dead-drop:own-vaults', JSON.stringify(next));
                      } catch (e) { setCreateError(describeError(e)); }
                      finally { setVaultBusy(false); }
                    }}>
                    {vaultBusy ? <><span className="spin" /> Deploying vault</> : `Deploy my ${cAsset} vault (one click)`}
                  </button>
                )}
              </div>

              <BearerWarning context="create" />
              {signerPicker}

              <button type="button" className="btn btn-primary" onClick={onCreate} disabled={creating}>
                {creating ? <><span className="spin" /> Creating</> : 'Create invoice →'}
              </button>
              {createError && <div className="notice error" role="alert">{createError}</div>}

              {receipt && (
                <div className="receipt" aria-live="polite">
                  <div className="receipt-head">
                    <span>Invoice receipt</span>
                    <span className="verified">Ready to send ✓</span>
                  </div>
                  <div className="receipt-body">
                    <ReceiptRow k="Buyer pays this address" v={receipt.w} copy={receipt.w} big delay={0} />
                    <ReceiptRow k="Amount due" v={`${receipt.amount} ${receipt.asset}`} delay={70} />
                    <ReceiptRow k="Invoice number" v={receipt.id} copy={receipt.id} delay={140} />
                    <ReceiptRow k="Vault" v={receipt.contractId} copy={receipt.contractId} delay={210} />
                    <ReceiptRow k="Code fingerprint (safe to share)" v={receipt.commitment} copy={receipt.commitment} delay={280} />
                    {receipt.note && <ReceiptRow k="Note" v={receipt.note} delay={350} />}
                    <ReceiptRow k="Refund unlocks" v={new Date(receipt.expiresAt).toLocaleString()} delay={420} />
                    {receipt.createTx && (
                      <ReceiptRow k="Receipt" v={receipt.createTx} copy={receipt.createTx} accent delay={490} />
                    )}
                    {receiptCode && (
                      <div className="receipt-row" style={{ animationDelay: '520ms' }}>
                        <div className="k"><span>Release code. Hidden, reveal anytime</span><CopyBtn text={receiptCode} label="Copy code" /></div>
                        <div className="v big">{showReceiptCode ? receiptCode : '••••••••••••'}</div>
                        <p className="hint">Put this code and your payout address inside your delivery. It is not in the share link. Reveal or copy it here anytime while this receipt is open. Only the buyer who paid can release with it, so you cannot release it yourself.</p>
                        <button type="button" className="btn btn-small" onClick={() => setShowReceiptCode((v) => !v)}>
                          {showReceiptCode ? 'Hide code' : 'Reveal code'}
                        </button>
                      </div>
                    )}
                    <div className="receipt-row" style={{ animationDelay: '560ms' }}>
                      <div className="k"><span>Share link + QR</span><CopyBtn text={shareUrl} label="Copy link" /></div>
                      <div className="qr-wrap">
                        {qr && <img src={qr} alt="QR code for the payment link" />}
                        <div className="qr-side">
                          <div className="v" style={{ marginBottom: 10 }}>{shareUrl}</div>
                          Send the link or QR to the buyer. It opens ready to pay.
                          It does <strong>not</strong> contain your release code, amount, or payout address.
                          Put the code and your payout address inside your delivery only.
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              )}
              {receipt && (
                <div className="notice warn">
                  Your release code is hidden on the receipt above. Reveal or copy
                  it anytime while this page is open. It is not saved after you
                  leave, so copy it into your delivery. Lose it and the buyer is
                  refunded after the deadline.
                  
                </div>
              )}
            </section>
          )}

          {mode === 'pay' && (
            <section>
              <div className="section-head"><h2>Pay an invoice</h2></div>
              <p className="section-sub">
                Open the seller's link, or paste the payment address. Check the
                amount, pay once. Your money is held safely until you release it.
              </p>

              <div className="field">
                <label htmlFor="p-w">Payment address from the seller</label>
                <textarea id="p-w" className="mono" rows={3} value={pW}
                  onChange={(e) => setPW(e.target.value)} placeholder="W…" spellCheck={false} />
                {decodedPay?.ok && (
                  <p className="hint">
                    <span className="verified">Address valid ✓</span>{' '}
                    Vault <span style={{ fontFamily: 'var(--mono)', fontSize: 12 }}>{short(decodedPay.contractId, 8)}</span>{' '}
                    · Invoice number <span style={{ fontFamily: 'var(--mono)', fontSize: 12 }}>{decodedPay.invoiceId.toString()}</span>
                  </p>
                )}
                {decodedPay && !decodedPay.ok && <p className="hint" style={{ color: 'var(--danger)' }}>{decodedPay.error}</p>}
              </div>

              <div className="field">
                <label htmlFor="p-amount">Amount</label>
                <div className="amount-wrap">
                  <input id="p-amount" inputMode="decimal" value={pAmount}
                    onChange={(e) => setPAmount(e.target.value)} placeholder="25" />
                  <select aria-label="Asset" value={pAsset} onChange={(e) => setPAsset(e.target.value as AssetCode)}>
                    <option value="XLM">XLM</option>
                    <option value="USDC">USDC</option>
                  </select>
                </div>
                <p className="hint">
                  {signerMode === 'demo' && (
                    <> · Practice balance: {balances.xlm === null ? 'not funded' : `${balances.xlm} XLM`}
                    {balances.usdc !== null && ` · ${balances.usdc} USDC`}</>
                  )}
                </p>
              </div>

              {signerPicker}

              

              <button type="button" className="btn btn-primary" onClick={onPay}
                disabled={paying || !decodedPay?.ok}>
                {paying ? <><span className="spin" /> Paying</> : `Pay ${pAmount || '-'} ${pAsset} →`}
              </button>
              {payError && <div className="notice error" role="alert">{payError}</div>}
              {payResult && (
                <div className="notice ok" role="status">
                  Paid and held safely. When your delivery arrives, release it right here. No need to switch tabs.<br />
                  <span className="hash-live">{payResult.hash}</span><br />
                  <a href={labTxUrl(payResult.hash)} target="_blank" rel="noreferrer">Stellar Lab ↗</a>{' '}
                  <a href={expertTxUrl(payResult.hash)} target="_blank" rel="noreferrer">Stellar Expert ↗</a>
                  <div style={{ marginTop: 10 }}>
                    <CopyBtn text={payResult.hash} label="Copy tx hash" />
                  </div>
                </div>
              )}
              {payResult && (
                <div className="field" style={{ marginTop: 18 }}>
                  <label htmlFor="pay-release-code">Release code from the delivery</label>
                  <input id="pay-release-code" className="mono" type="password" value={clPass}
                    onChange={(e) => setClPass(e.target.value)} placeholder="e.g. velvet-harbor-cipher-1234"
                    autoComplete="off" />
                  <label htmlFor="pay-seller" style={{ marginTop: 12 }}>Seller payout address (from the delivery)</label>
                  <input id="pay-seller" className="mono" value={clSeller}
                    onChange={(e) => setClSeller(e.target.value)} placeholder="G... from the delivery"
                    spellCheck={false} autoComplete="off" />
                  <p className="hint">Only the wallet that paid can release. If payment is still being credited, wait a moment and retry.</p>
                  <button type="button" className="btn btn-primary" onClick={() => onClaim('claim')}
                    disabled={claimBusy !== null}>
                    {claimBusy === 'claim' ? <><span className="spin" /> Releasing</> : 'Release payment →'}
                  </button>
                  {claimError && <div className="notice error" role="alert">{claimError}</div>}
                  {claimResult && claimResult.action === 'claim' && (
                    <div className="notice ok" role="status">
                      Released. Seller paid.<br />
                      <span className="hash-live">{claimResult.hash}</span><br />
                      <a href={labTxUrl(claimResult.hash)} target="_blank" rel="noreferrer">Stellar Lab ↗</a>{' '}
                      <a href={expertTxUrl(claimResult.hash)} target="_blank" rel="noreferrer">Stellar Expert ↗</a>
                    </div>
                  )}
                </div>
              )}
            </section>
          )}

          {mode === 'claim' && (
            <section>
              <div className="section-head"><h2>Release payment</h2></div>
              <p className="section-sub">
                Got your delivery? Sign with the wallet that paid, enter the release code inside it. The money
                goes to the seller automatically. No delivery by the deadline?
                Refund the buyer instead.
              </p>

              <div className="field-row">
                <div className="field">
                  <label htmlFor="cl-id">Invoice number</label>
                  <input id="cl-id" className="mono" inputMode="numeric" value={clId}
                    onChange={(e) => setClId(e.target.value)} placeholder="e.g. 1048576" />
                </div>
                <div className="field">
                  <label htmlFor="cl-asset">Money type</label>
                  <select id="cl-asset" value={clAsset} onChange={(e) => setClAsset(e.target.value as AssetCode)}>
                    <option value="XLM">XLM</option>
                    <option value="USDC">USDC</option>
                  </select>
                </div>
              </div>
              <p className="hint">Pick the money type on the invoice.</p>
              <div className="field">
                <label htmlFor="cl-pass">Release code from the delivery</label>
                <input id="cl-pass" className="mono" type="password" value={clPass}
                  onChange={(e) => setClPass(e.target.value)} placeholder="e.g. velvet-harbor-cipher-1234"
                  autoComplete="off" />
                <p className="hint">Wrong code, no release. Right code, seller gets paid instantly.</p>
              </div>

              <div className="field">
                <label htmlFor="cl-seller">Seller payout address (from the delivery)</label>
                <input id="cl-seller" className="mono" value={clSeller}
                  onChange={(e) => setClSeller(e.target.value)} placeholder="G... from the delivery"
                  spellCheck={false} autoComplete="off" />
                <p className="hint">
                  Hidden on chain until now. The contract checks it against the
                  hash stored at creation, so money can only go to that address.
                </p>
              </div>
              <div className="field">
                <label htmlFor="cl-vault">Vault address</label>
                <input id="cl-vault" className="mono" value={clVault}
                  onChange={(e) => setClVault(e.target.value)} placeholder="C... filled from payment link"
                  spellCheck={false} autoComplete="off" />
              </div>

              <BearerWarning context="claim" />
              {signerPicker}

              <div className="btn-row">
                <button type="button" className="btn btn-primary" style={{ width: 'auto' }}
                  onClick={() => onClaim('claim')} disabled={claimBusy !== null}>
                  {claimBusy === 'claim' ? <><span className="spin" /> Releasing</> : 'Release payment →'}
                </button>
                <button type="button" className="btn" onClick={() => onClaim('refund')}
                  disabled={claimBusy !== null}>
                  {claimBusy === 'refund' ? <><span className="spin" /> Refunding</> : 'Refund buyer'}
                </button>
              </div>
              {claimError && <div className="notice error" role="alert">{claimError}</div>}
              {claimResult && (
                <div className="notice ok" role="status">
                  {claimResult.action === 'claim' ? 'Released. seller paid' : 'Refunded to buyer'}.<br />
                  <span className="hash-live">{claimResult.hash}</span><br />
                  <a href={labTxUrl(claimResult.hash)} target="_blank" rel="noreferrer">Stellar Lab ↗</a>{' '}
                  <a href={expertTxUrl(claimResult.hash)} target="_blank" rel="noreferrer">Stellar Expert ↗</a>
                </div>
              )}
            </section>
          )}

          <div className="how" aria-label="How it works" data-reveal>
            <div>
              
              <h4>1 · Create</h4>
              <p>Seller sets amount, gets a payment link and a release code to put in the delivery.</p>
            </div>
            <div>
              
              <h4>2 · Pay</h4>
              <p>Buyer pays the link. Money is held safely, tagged with the invoice number.</p>
            </div>
            <div>
              
              <h4>3 · Release</h4>
              <p>Buyer enters the code from the delivery, seller gets paid. No code by deadline, buyer refunded.</p>
            </div>
          </div>
        </main>

        <aside className="col-side">
          {/* wallet */}
          <section className="panel" data-reveal>
            <div className="panel-head"><h3>Wallet</h3></div>
            <p className="panel-sub">
              Practice with free test money, or connect your own wallet.
            </p>
            <div className="bearer bearer-small" role="note">
              <span className="bearer-mark" aria-hidden="true" />
              <p><strong>Practice wallet.</strong> Test money only, anyone with this device can use it. Never send it real money.</p>
            </div>
            <div className="kv"><span className="k">Practice address</span>
              <span className="v">{short(demoKp.publicKey(), 12)} <CopyBtn text={demoKp.publicKey()} /></span></div>
            <div className="kv"><span className="k">XLM balance</span>
              <span className="v">{balanceBusy ? '…' : balances.xlm === null ? 'empty' : balances.xlm}</span></div>
            <div className="kv"><span className="k">USDC balance</span>
              <span className="v">{balances.usdc === null ? '-' : balances.usdc}</span></div>
            {external && (
              <div className="kv"><span className="k">{external.label}</span>
                <span className="v">{short(external.address, 12)}</span></div>
            )}
            <div className="btn-row" style={{ marginTop: 16 }}>
              <button type="button" className="btn" disabled={fundBusy}
                onClick={async () => {
                  setFundBusy(true); setWalletMsg(null);
                  try {
                    await fundWithFriendbot(demoKp.publicKey());
                    await refreshBalances(demoKp.publicKey());
                    setWalletMsg('Free test money added.');
                  } catch (e) { setWalletMsg(describeError(e)); }
                  finally { setFundBusy(false); }
                }}>
                {fundBusy ? <><span className="spin" /> Getting test money</> : 'Get free test money'}
              </button>
              <button type="button" className="btn" disabled={balanceBusy}
                onClick={() => refreshBalances(demoKp.publicKey())}>
                Refresh
              </button>
            </div>
            <div className="btn-row" style={{ marginTop: 12 }}>
              <button type="button" className="btn btn-small" onClick={connectExternal} disabled={connecting}>
                {connecting ? 'Connecting…' : external ? 'Reconnect wallet' : 'Connect my wallet'}
              </button>
              <button type="button" className="btn btn-small"
                onClick={() => { setDemoKp(resetDemoWallet()); setWalletMsg('New practice wallet made. Get free test money to use it.'); }}>
                New practice wallet
              </button>
            </div>
            {walletMsg && <div className="notice warn" role="status">{walletMsg}</div>}
          </section>

          {/* proof */}
          <section className="panel" data-reveal>
            <div className="panel-head"><h3>Payment receipt</h3></div>
            <p className="panel-sub">
              Check whether an invoice was paid, using its number or the
              receipt code from payment. Recent payments only.
            </p>
            <div className="field-row">
              <div className="field">
                <label htmlFor="pr-id">Invoice number</label>
                <input id="pr-id" className="mono" inputMode="numeric" value={prId}
                  onChange={(e) => setPrId(e.target.value)} placeholder="e.g. 3" />
              </div>
              <div className="field">
                <label htmlFor="pr-asset">Asset</label>
                <select id="pr-asset" value={prAsset} onChange={(e) => setPrAsset(e.target.value as AssetCode)}>
                  <option value="XLM">XLM</option>
                  <option value="USDC">USDC</option>
                </select>
              </div>
            </div>
            <button type="button" className="btn btn-block" onClick={onProofById} disabled={proofBusy}>
              {proofBusy ? <><span className="spin" /> Checking</> : 'Check if paid'}
            </button>
            <div className="field" style={{ marginTop: 18 }}>
              <label htmlFor="pr-hash">Or receipt code</label>
              <input id="pr-hash" className="mono" value={prHash}
                onChange={(e) => setPrHash(e.target.value)} placeholder="Paste receipt code" spellCheck={false} />
            </div>
            <button type="button" className="btn btn-block" onClick={onProofByHash} disabled={proofBusy}>
              {proofBusy ? <><span className="spin" /> Checking</> : 'Check receipt'}
            </button>

            {proofError && <div className="notice error" role="alert">{proofError}</div>}

            {hits !== null && hits.length === 0 && (
              <div className="empty">
                <span className="micro-label">No payment found</span>
                No payment found for invoice {prId} in {prAsset}. It may not be
                paid yet, may be older than recent records, or paid in the other money type.
              </div>
            )}
            {hits?.map((h) => (
              <div className="proof-hit" key={`${h.txHash}-${h.ledger}`}>
                <div className="micro-label"><span className="verified">Verified payment ✓</span> · invoice {h.muxedId}</div>
                <div className="amt">
                  {h.amountStroops !== null ? fromStroops(h.amountStroops) : '-'}{' '}
                  <span className="unit">{prAsset}</span>
                </div>
                <div className="kv"><span className="k">Network block</span><span className="v">{h.ledger.toLocaleString()}</span></div>
                {h.from && <div className="kv"><span className="k">From</span><span className="v">{short(h.from, 10)}</span></div>}
                {h.toContract && <div className="kv"><span className="k">To vault</span><span className="v">{short(h.toContract, 10)}</span></div>}
                <div style={{ marginTop: 12 }}>
                  <div className="hash-live">{h.txHash}</div>
                  <div style={{ marginTop: 8, display: 'flex', gap: 14, alignItems: 'center', flexWrap: 'wrap' }}>
                    <a href={labTxUrl(h.txHash)} target="_blank" rel="noreferrer"
                      style={{ color: 'var(--accent)', fontFamily: 'var(--mono)', fontSize: 12 }}>Stellar Lab ↗</a>
                    <a href={expertTxUrl(h.txHash)} target="_blank" rel="noreferrer"
                      style={{ color: 'var(--accent)', fontFamily: 'var(--mono)', fontSize: 12 }}>Stellar Expert ↗</a>
                    <CopyBtn text={h.txHash} label="Copy receipt" />
                  </div>
                </div>
              </div>
            ))}

            {txProof && (
              <div className="proof-hit">
                <div className="micro-label">
                  Receipt{' '}
                  <span className={txProof.status === 'SUCCESS' ? 'verified' : ''}>{txProof.status}</span>
                </div>
                <div className="hash-live">{txProof.hash}</div>
                {txProof.ledger !== undefined && (
                  <div className="kv"><span className="k">Network block</span><span className="v">{txProof.ledger.toLocaleString()}</span></div>
                )}
                {txProof.createdAt !== undefined && (
                  <div className="kv"><span className="k">Closed</span>
                    <span className="v">{new Date(txProof.createdAt * 1000).toLocaleString()}</span></div>
                )}
                {txProof.transfers.length === 0 && (
                  <p className="panel-sub" style={{ margin: '12px 0 0' }}>
                    {txProof.status === 'NOT_FOUND'
                      ? 'Not found in recent records. It may be too old, or the code is wrong.'
                      : 'No payment inside this receipt.'}
                  </p>
                )}
                {txProof.transfers.map((t, i) => (
                  <div key={i} style={{ marginTop: 12 }}>
                    <div className="amt">
                      {t.amountStroops !== null ? fromStroops(t.amountStroops) : '-'}{' '}
                      <span className="unit">TRANSFER</span>
                    </div>
                    <div className="kv"><span className="k">Invoice number</span>
                      <span className={`v${t.muxedId ? ' accent' : ''}`}>{t.muxedId ?? 'none. not an invoice payment'}</span></div>
                    {t.from && <div className="kv"><span className="k">From</span><span className="v">{short(t.from, 10)}</span></div>}
                    {t.to && <div className="kv"><span className="k">To</span><span className="v">{short(t.to, 10)}</span></div>}
                  </div>
                ))}
                <div style={{ marginTop: 12, display: 'flex', gap: 14 }}>
                  <a href={labTxUrl(txProof.hash)} target="_blank" rel="noreferrer"
                    style={{ color: 'var(--accent)', fontFamily: 'var(--mono)', fontSize: 12 }}>Stellar Lab ↗</a>
                  <a href={expertTxUrl(txProof.hash)} target="_blank" rel="noreferrer"
                    style={{ color: 'var(--accent)', fontFamily: 'var(--mono)', fontSize: 12 }}>Stellar Expert ↗</a>
                </div>
              </div>
            )}
          </section>

          {/* saved */}
          <section className="panel" data-reveal>
            <div className="panel-head"><span className="num">S</span><h3>Your invoices</h3></div>
            <p className="panel-sub">Invoices made in this browser. Release codes are never saved here.</p>
            {invoices.length === 0 && (
              <div className="empty">
                <span className="micro-label">Nothing here yet</span>
                Create an invoice and it will be kept here.
              </div>
            )}
            {invoices.map((inv) => (
              <button key={`${inv.id}-${inv.w}`} type="button" className="saved-item" onClick={() => loadInvoice(inv)}>
                <span className="top">
                  <span>{inv.amount} {inv.asset}{inv.demo ? ' · practice' : ''}</span>
                  <span>#{inv.id.length > 14 ? `${inv.id.slice(0, 14)}…` : inv.id}</span>
                </span>
                {inv.note && <span className="note">{inv.note}</span>}
                <span className="w">{inv.w}</span>
              </button>
            ))}
          </section>
        </aside>
      </div>

      <section className="manifesto" aria-label="The principle">
        <div className="rule-draw" />
        <h2>
          <span className="mline"><span className="mline-inner">The release code</span></span>
          <span className="mline"><span className="mline-inner">is the <span className="drop">money.</span></span></span>
        </h2>
        <p data-reveal>
          A dead drop works because nobody has to meet. The vault holds the
          money, the payment address names the invoice, and one code inside
          the delivery releases it to the seller. No delivery, no code, buyer
          refunded. That is the whole design, stated plainly.
        </p>
      </section>

      <footer>
        <span>Dead-Drop. pay, deliver, release</span>
        <span>Vault <code>{ESCROW_CONTRACT_ID}</code></span>
      </footer>
    </div>
  );
}
