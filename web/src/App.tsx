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
  autoReleaseInvoice,
  claimInvoice,
  connectExternalWallet,
  createInvoiceOnChain,
  decodeW,
  demoInvoiceId,
  demoSigner,
  fetchInvoice,
  deriveW,
  describeError,
  fetchBalances,
  findPaymentProof,
  fromStroops,
  fundWithFriendbot,
  latestLedger,
  markDelivered,
  attachFileHash,
  confirmDownload,
  loadOrCreateDemoWallet,
  payInvoice,
  proofByTxHash,
  refundInvoice,
  resetDemoWallet,
  sacId,
  sha256Hex,
  toStroops,
  type Balances,
  type OnChainInvoice,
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
  windowMins: number;
  demo: boolean;
  createTx?: string;
  /* Seller-only, kept in this browser localStorage so tapping your
     invoice can reveal the code and mark delivered. Never sent to a
     server. Anyone using this browser profile can reveal it. */
  code?: string;
  seller?: string;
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

/* ------------------------------------------------------- release link
   Payload carried in the release link fragment. It has the code and
   seller payout address the buyer needs to release. It never goes to
   a server, and release cannot work before payment. */
interface DeliveryPacket {
  code: string;
  seller: string;
  invoiceId?: string;
  asset?: AssetCode;
  vault?: string;
  w?: string;
}

function encodePacketFragment(pk: DeliveryPacket): string {
  const json = JSON.stringify(pk);
  return btoa(String.fromCharCode(...new TextEncoder().encode(json)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodePacketFragment(raw: string): DeliveryPacket | null {
  try {
    const b64 = raw.replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    const pk = JSON.parse(new TextDecoder().decode(bytes)) as DeliveryPacket;
    return pk && pk.code && pk.seller ? pk : null;
  } catch {
    return null;
  }
}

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
        <strong>{context === 'create' ? 'One message to the buyer.' : 'Only release after delivery.'}</strong>{' '}
        {context === 'create'
          ? 'After creating, copy the one message on your receipt and send it. It has the payment link and the release link. Release cannot work before payment, and only the buyer who paid can release or refund.'
          : 'Money always goes to the seller who created the invoice. Refund opens if seller misses the delivery deadline, or in the check window after they mark if delivery is fake. Silence after check window pays seller.'}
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
          <strong>Testnet demo.</strong> No real money.
        </p>
      )}
    </div>
  );
}

function MarkDeliveredBox({ proofText, setProofText, onMark, busy, status, deliveredAt }: {
  proofText: string; setProofText: (v: string) => void; onMark: () => void;
  busy: boolean; status?: string; deliveredAt?: number | bigint | null;
}) {
  return (
    <div className="mark-box">
      <h4>Seller delivered?</h4>
      <p>
        Seller only. Mark delivered before or as you hand over the goods,
        and before the delivery deadline. Delivering without marking is
        your fault: after the deadline the buyer can refund and you can
        no longer mark. Marking starts the buyer check window, at most
        24 hours. Buyer can refund in that window if delivery is fake.
      </p>
      <input className="mono proof-input" value={proofText}
        onChange={(e) => setProofText(e.target.value)}
        placeholder="Optional proof: tracking number, file hash, or link"
        aria-label="Delivery proof" autoComplete="off" spellCheck={false} />
      <button type="button" className="btn" onClick={onMark}
        disabled={busy || status !== 'Funded' || Boolean(deliveredAt)}>
        {busy ? <><span className="spin" /> Marking</>
          : deliveredAt ? 'Delivery marked'
          : status === 'Funded' ? 'Mark delivered'
          : status === 'Open' ? 'Waiting for buyer to pay first'
          : 'Mark delivered'}
      </button>
      {status === 'Open' && <p className="hint">Mark delivered opens after the buyer pays.</p>}
    </div>
  );
}

/* Digital delivery: file encrypted in seller browser with a key
   derived from release code. Encrypted .ddrop package travels off
   chain. Plaintext hash is committed on chain before payment.
   Buyer confirms download on chain (refund closes), then this page
   decrypts. Physical/service invoices skip all of this. */
interface DdropPackage { v: 1; name: string; type: string; hash: string; iv: string; data: string }
const b64 = (buf: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(buf as ArrayBuffer)));
const unb64 = (t: string) => Uint8Array.from(atob(t), (c) => c.charCodeAt(0));
async function fileKey(code: string, invoiceId: string) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(code), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: new TextEncoder().encode(`dead-drop-file:${invoiceId}`), iterations: 120000, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function encryptFile(file: File, code: string, invoiceId: string): Promise<DdropPackage> {
  const plain = await file.arrayBuffer();
  const hashBuf = await crypto.subtle.digest('SHA-256', plain);
  const hash = [...new Uint8Array(hashBuf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await fileKey(code, invoiceId), plain);
  return { v: 1, name: file.name, type: file.type || 'application/octet-stream', hash, iv: b64(iv), data: b64(data) };
}
async function decryptPackage(pkg: DdropPackage, code: string, invoiceId: string): Promise<Blob> {
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: unb64(pkg.iv) }, await fileKey(code, invoiceId), unb64(pkg.data));
  const hashBuf = await crypto.subtle.digest('SHA-256', plain);
  const hash = [...new Uint8Array(hashBuf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  if (hash !== pkg.hash) throw new Error('Decrypted file hash does not match. Wrong code or damaged package.');
  return new Blob([plain], { type: pkg.type });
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
  const [receiptSeller, setReceiptSeller] = useState<string | null>(null);
  const [showReceiptCode, setShowReceiptCode] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<Invoice | null>(null);
  const [digitalFile, setDigitalFile] = useState<File | null>(null);
  const [ddropUrl, setDdropUrl] = useState<string | null>(null);
  const [ddropName, setDdropName] = useState('');
  const [dlPkg, setDlPkg] = useState<DdropPackage | null>(null);
  const [dlBusy, setDlBusy] = useState(false);
  const [dlMsg, setDlMsg] = useState<string | null>(null);
  const [qr, setQr] = useState<string | null>(null);

  /* pay */
  const [pW, setPW] = useState('');
  const [pAmount, setPAmount] = useState('');
  const [pAsset, setPAsset] = useState<AssetCode>('XLM');
  const [paying, setPaying] = useState(false);
  const [payError, setPayError] = useState<string | null>(null);
  const [payResult, setPayResult] = useState<{ hash: string; ledger?: number } | null>(null);
  const [payInv, setPayInv] = useState<OnChainInvoice | null>(null);
  const [payStatusBusy, setPayStatusBusy] = useState(false);
  const [payStatusError, setPayStatusError] = useState<string | null>(null);

  /* claim */
  const [clId, setClId] = useState('');
  const [clSeller, setClSeller] = useState('');
  const [clVault, setClVault] = useState('');
  const [clPass, setClPass] = useState('');
  const [clAsset, setClAsset] = useState<AssetCode>('XLM');
  const [claimBusy, setClaimBusy] = useState<'claim' | 'refund' | 'auto' | 'delivered' | null>(null);
  const [proofText, setProofText] = useState('');
  const [claimError, setClaimError] = useState<string | null>(null);
  const [claimResult, setClaimResult] = useState<{ hash: string; action: string } | null>(null);
  const [packetLoaded, setPacketLoaded] = useState(false);
  const [chainInv, setChainInv] = useState<OnChainInvoice | null>(null);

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
    const frag = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    const rawPacket = frag.get('release');
    if (rawPacket) {
      const pk = decodePacketFragment(rawPacket);
      if (pk) {
        if (pk.w) setPW(pk.w);
        if (pk.asset) { setPAsset(pk.asset); setClAsset(pk.asset); setPrAsset(pk.asset); }
        if (pk.invoiceId) { setClId(pk.invoiceId); setPrId(pk.invoiceId); }
        if (pk.vault) setClVault(pk.vault);
        setClPass(pk.code);
        setClSeller(pk.seller);
        setPacketLoaded(true);
        setMode('claim');
      }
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

  const deliveryPacket = useMemo(() => {
    if (!receipt || !receiptCode || !receiptSeller) return null;
    return {
      code: receiptCode, seller: receiptSeller, invoiceId: receipt.id,
      asset: receipt.asset, vault: receipt.contractId, w: receipt.w,
    } as DeliveryPacket;
  }, [receipt, receiptCode, receiptSeller]);

  const releaseUrl = useMemo(() => {
    if (!receipt || !deliveryPacket) return '';
    const u = new URL(window.location.href);
    u.search = '';
    u.searchParams.set('w', receipt.w);
    u.searchParams.set('asset', receipt.asset);
    u.hash = `release=${encodePacketFragment(deliveryPacket)}`;
    return u.toString();
  }, [receipt, deliveryPacket]);

  const oneMessage = useMemo(() => {
    if (!receipt) return '';
    return [
      `Pay here: ${shareUrl}`,
      `After delivery, release here: ${releaseUrl}`,
      '',
      `Money is held safely. Seller must mark delivered within ${receipt.windowMins} minutes of you paying. Release after delivery. Refund opens if seller misses that deadline, or in the check window after they mark if delivery is fake. Silence after check window pays seller.`,
    ].join('\n');
  }, [receipt, shareUrl, releaseUrl]);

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
      if (!Number.isFinite(minutes) || minutes < 10 || minutes > 43200) throw new Error('Delivery window must be between 10 minutes and 30 days.');
      if (cPass.length < 8) throw new Error('Release code must be at least 8 characters.');
      const { hex, bytes } = await sha256Hex(cPass);

      let invoiceId: bigint;
      let createTx: string | undefined;
      let sellerAddress = demoKp.publicKey();
      // One escrow instance per asset: the W... must encode the vault for
      // THIS asset, or payments land in the wrong contract.
      // Automatic vault. No choice for the user to make.
      let vaultId = escrowForAsset(cAsset);
      if (IS_DEMO_MODE) {
        invoiceId = demoInvoiceId();
        vaultId = ESCROW_CONTRACT_ID;
      } else {
        if (!vaultId) throw new Error(`No ${cAsset} escrow instance is configured.`);
        if (signerMode === 'demo' && (balances.xlm === null || Number(balances.xlm) < 5)) {
          await getFreeTestMoney('5');
        }
        const signer = await getSigner();
        sellerAddress = signer.address;
        const res = await createInvoiceOnChain({
          signer, amount: cAmount, asset: cAsset, commitment: bytes,
          windowSecs: Math.round(minutes * 60),
          vaultId: vaultId ?? undefined,
        });
        invoiceId = res.invoiceId;
        createTx = res.hash;
        vaultId = res.contractId;
      }
      let pkg: DdropPackage | null = null;
      if (digitalFile) {
        if (digitalFile.size > 5 * 1024 * 1024) throw new Error('Digital file must be 5 MB or smaller for this demo.');
        pkg = await encryptFile(digitalFile, cPass, invoiceId.toString());
        const signer2 = await getSigner();
        await attachFileHash({ signer: signer2, invoiceId, releaseCode: cPass, fileHashHex: pkg.hash, asset: cAsset, vaultId });
        const blob = new Blob([JSON.stringify(pkg)], { type: 'application/json' });
        setDdropUrl(URL.createObjectURL(blob));
        setDdropName(`${digitalFile.name}.ddrop`);
      } else { setDdropUrl(null); }
      const w = deriveW(vaultId, invoiceId);
      const now = Date.now();
      const inv: Invoice = {
        id: invoiceId.toString(), w, amount: cAmount, asset: cAsset,
        note: cNote.trim(), commitment: hex, contractId: vaultId,
        createdAt: now, windowMins: minutes,
        demo: IS_DEMO_MODE, createTx, code: cPass, seller: sellerAddress,
      };
      setReceipt(inv);
      setReceiptCode(cPass);
      setReceiptSeller(sellerAddress);
      setShowReceiptCode(false);
      setShowPass(false);
      setCPass(suggestReleaseCode());
      saveInvoice(inv);
      setPW(w); setPAmount(cAmount); setPAsset(cAsset);
      setClId(inv.id); setClAsset(cAsset); setClVault(inv.contractId); setPrId(inv.id); setPrAsset(cAsset);
      setClPass(cPass); setClSeller(sellerAddress);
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

  const currentAddress = signerMode === 'demo' ? demoKp.publicKey() : external?.address ?? null;
  const ownInvoice = Boolean(decodedPay?.ok && (
    invoices.some((i) => i.id === decodedPay.invoiceId.toString() && i.w === decodedPay.w)
    || (clSeller && currentAddress && clSeller.trim().toUpperCase() === currentAddress.toUpperCase())
    || (receiptSeller && currentAddress && receipt && receipt.id === decodedPay.invoiceId.toString()
      && receiptSeller.toUpperCase() === currentAddress.toUpperCase())
  ));
  const needsTestMoney = signerMode === 'demo' && pAsset === 'XLM' && Boolean(pAmount)
    && (balances.xlm === null || Number(balances.xlm) < Number(pAmount) + 1);

  const getFreeTestMoney = useCallback(async (needed?: string) => {
    setFundBusy(true);
    try {
      const res = await fundWithFriendbot(demoKp.publicKey(), needed);
      await refreshBalances(demoKp.publicKey());
      setWalletMsg(res.message);
      return res;
    } finally {
      setFundBusy(false);
    }
  }, [demoKp, refreshBalances]);

  const refreshPayStatus = useCallback(async () => {
    if (!decodedPay?.ok) { setPayInv(null); return null; }
    setPayStatusBusy(true);
    try {
      const inv = await fetchInvoice(decodedPay.contractId, decodedPay.invoiceId);
      setPayInv(inv);
      setChainInv(inv);
      setPAmount(fromStroops(inv.amountStroops));
      setPayStatusError(null);
      return inv;
    } catch {
      setPayInv(null);
      setPayStatusError('Could not check if this invoice is already paid. Do not pay until the status loads. Tap Check status again.');
      return null;
    } finally {
      setPayStatusBusy(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [decodedPay?.ok ? decodedPay.w : '']);

  /* The W... itself says which vault (hence which asset) it belongs to.
     Sync selectors, then read live status. Refresh on load, when the
     tab regains focus, and every 10 seconds on the pay page, so a
     payment made in another browser shows up here before a second pay. */
  useEffect(() => {
    if (decodedPay?.ok) {
      const vaultAsset = assetForEscrow(decodedPay.contractId);
      if (vaultAsset) { setPAsset(vaultAsset); setClAsset(vaultAsset); setPrAsset(vaultAsset); }
      setClId(decodedPay.invoiceId.toString());
      setClVault(decodedPay.contractId);
      setPrId(decodedPay.invoiceId.toString());
      refreshPayStatus();
    } else {
      setPayInv(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [decodedPay?.ok ? decodedPay.w : '']);

  useEffect(() => {
    if (mode !== 'pay' && mode !== 'claim') return;
    const refresh = () => { refreshPayStatus(); refreshChain(); };
    const onVisible = () => { if (!document.hidden) refresh(); };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', onVisible);
    const t = window.setInterval(refresh, 10000);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', onVisible);
      window.clearInterval(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, refreshPayStatus]);

  const onPay = async () => {
    setPayError(null);
    setPayResult(null);
    setPaying(true);
    try {
      if (!decodedPay?.ok) throw new Error(decodedPay?.error ?? 'Paste the payment link from the seller first.');
      if (ownInvoice) throw new Error('You created this invoice. Send the payment link to the buyer. You cannot pay yourself.');
      const live = await refreshPayStatus();
      if (!live) throw new Error('Could not check if this invoice is already paid. Do not pay yet. Tap Check status again.');
      if (live.status !== 'Open') {
        throw new Error(live.status === 'Funded'
          ? 'Already paid. Money is held safely and waiting for delivery. Do not pay again.'
          : live.status === 'Claimed'
            ? 'Already paid and released to the seller. Do not pay again.'
            : 'Already refunded to the buyer. Do not pay this invoice again.');
      }
      const amount = fromStroops(live.amountStroops);
      if (signerMode === 'demo' && pAsset === 'XLM'
        && (balances.xlm === null || Number(balances.xlm) < Number(amount) + 1)) {
        setWalletMsg('Getting free test money first, then paying.');
        await getFreeTestMoney(amount);
      }
      if (signerMode === 'demo' && pAsset === 'USDC'
        && (balances.usdc === null || Number(balances.usdc) < Number(amount))) {
        throw new Error('Practice wallet has no test USDC. Ask the seller for an XLM invoice, or connect your own wallet with test USDC.');
      }
      const signer = await getSigner();
      if (clSeller && signer.address.toUpperCase() === clSeller.trim().toUpperCase()) {
        throw new Error('You are the seller on this invoice. Send the payment link to the buyer.');
      }
      const res = await payInvoice({ signer, w: pW, amount, asset: pAsset });
      setPayResult(res);
      setPrHash(res.hash);
      setPrId(decodedPay.invoiceId.toString());
      setPrAsset(pAsset);
      await refreshPayStatus();
      refreshBalances(demoKp.publicKey());
    } catch (e) {
      setPayError(describeError(e));
      refreshPayStatus();
    } finally {
      setPaying(false);
    }
  };

  /* ------------------------------------------------------------- claim */
  const refreshChain = useCallback(async () => {
    if (!/^\d+$/.test(clId.trim())) return;
    const vault = clVault.trim() || escrowForAsset(clAsset);
    if (!vault) return;
    try { setChainInv(await fetchInvoice(vault, BigInt(clId.trim()))); } catch { setChainInv(null); }
  }, [clId, clVault, clAsset]);
  useEffect(() => { refreshChain(); }, [refreshChain]);

  const onClaim = async (action: 'claim' | 'refund' | 'auto' | 'delivered') => {
    setClaimError(null);
    setClaimResult(null);
    setClaimBusy(action);
    try {
      if (!/^\d+$/.test(clId.trim())) throw new Error('Invoice number must be a whole number.');
      const invoiceId = BigInt(clId.trim());
      if ((action === 'claim' || action === 'delivered') && !clPass) throw new Error('Open the release link from the seller, or type the release code.');
      if ((action === 'claim' || action === 'auto') && !clSeller.trim()) throw new Error('Open the release link from the seller. It carries the payout address.');
      const signer = await getSigner();
      const sellerAddress = clSeller.trim();
      const vaultId = clVault.trim() || undefined;
      const res =
        action === 'claim' ? await claimInvoice({ signer, invoiceId, releaseCode: clPass, sellerAddress, asset: clAsset, vaultId })
        : action === 'auto' ? await autoReleaseInvoice({ signer, invoiceId, sellerAddress, asset: clAsset, vaultId })
        : action === 'delivered' ? await markDelivered({ signer, invoiceId, releaseCode: clPass, proofText, asset: clAsset, vaultId })
        : await refundInvoice({ signer, invoiceId, asset: clAsset, vaultId });
      setClaimResult({ hash: res.hash, action });
      setPrHash(res.hash);
      setTimeout(refreshChain, 1500);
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

  const onDownloadFile = async () => {
    setDlMsg(null); setDlBusy(true);
    try {
      if (!dlPkg) throw new Error('Pick the .ddrop package the seller sent first.');
      if (!clPass) throw new Error('Open the release link from the seller first. It carries the unlock code.');
      if (chainInv?.fileHash && chainInv.fileHash !== dlPkg.hash) throw new Error('That package does not match the file hash committed on this invoice.');
      const signer = await getSigner();
      if (!chainInv?.downloadedAt) {
        await confirmDownload({ signer, invoiceId: BigInt(clId), fileHashHex: dlPkg.hash, asset: clAsset, vaultId: clVault || undefined });
        setDlMsg('Download confirmed on chain. Refund is now closed. Unlocking file.');
      }
      const blob = await decryptPackage(dlPkg, clPass, clId);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a'); a.href = url; a.download = dlPkg.name; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      setDlMsg('File unlocked and downloaded. Release payment to seller when ready, or silence after check window pays them.');
      refreshChain();
    } catch (e) { setDlMsg(describeError(e)); } finally { setDlBusy(false); }
  };

  const loadInvoice = (inv: Invoice) => {
    /* Tapping your invoice opens your seller view: code reveal and
       Mark delivered live here, no Release tab needed. */
    setReceipt(inv);
    setReceiptCode(inv.code ?? null);
    setReceiptSeller(inv.seller ?? null);
    setShowReceiptCode(false);
    setPW(inv.w); setPAmount(inv.amount); setPAsset(inv.asset);
    setClId(inv.id); setClAsset(inv.asset); setClVault(inv.contractId); setPrId(inv.id); setPrAsset(inv.asset);
    setClPass(inv.code ?? ''); setClSeller(inv.seller ?? '');
    setClaimError(null); setClaimResult(null);
    setMode('create');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const forgetSavedCode = (inv: Invoice) => {
    const next = invoices.map((i) => i.id === inv.id && i.w === inv.w ? { ...i, code: undefined } : i);
    setInvoices(next);
    localStorage.setItem(INVOICES_KEY, JSON.stringify(next));
    setReceipt({ ...inv, code: undefined });
    setReceiptCode(null); setClPass('');
  };

  const chooseDemoWallet = async () => {
    setSignerMode('demo');
    setWalletMsg('Filling your demo wallet with 10,000 free test XLM…');
    try {
      await getFreeTestMoney();
    } catch (e) {
      setWalletMsg(describeError(e));
    }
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

      <div className="wallet-bar" aria-label="Wallet">
        <span className="wallet-status">
          {signerMode === 'demo'
            ? <>Demo wallet · <b>{fundBusy ? 'filling…' : balances.xlm === null ? 'not filled yet' : `${balances.xlm} test XLM`}</b></>
            : external
              ? <>Connected · <b>{short(external.address, 8)}</b></>
              : 'No wallet connected'}
        </span>
        <span className="wallet-actions">
          <button type="button" className={signerMode === 'demo' ? 'wallet-btn active' : 'wallet-btn'} onClick={chooseDemoWallet} disabled={fundBusy}>
            {fundBusy ? 'Filling demo…' : 'Use demo wallet'}
          </button>
          <button type="button" className={signerMode === 'external' ? 'wallet-btn active' : 'wallet-btn'} onClick={connectExternal} disabled={connecting}>
            {connecting ? 'Connecting…' : external ? 'Reconnect wallet' : 'Connect wallet'}
          </button>
        </span>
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
            Money held safely until delivery. Seller marks delivered by the delivery deadline, buyer checks, then releases or refunds if fake. Missed deadline, buyer refunds.
          </p>
          <div className="masthead-meta">
            Money <b>Test only</b><br />
            Vault live <b>{short(ESCROW_CONTRACT_ID, 6)}</b><br />
            Steps <b>Create · Pay · Release</b>
          </div>
        </div>
        <div className="live-strip" role="status"><span className="verified">Live. test network</span><code>{ESCROW_CONTRACT_ID}</code><CopyBtn text={ESCROW_CONTRACT_ID} label="Copy vault address" /></div>
        <section className="wallet-start" aria-label="Start here, pick a wallet">
          <div>
            <p className="wallet-start-kicker">Start here · pick a wallet</p>
            <h2>{signerMode === 'demo' && balances.xlm !== null ? 'Demo wallet ready.' : 'No wallet? Use the demo.'}</h2>
            <p>Tap demo and we fill it for you automatically with <strong>10,000 free test XLM</strong>. No signup, no real money, nothing to go claim elsewhere. Or connect your own Stellar testnet wallet.</p>
            {walletMsg && <p className="wallet-start-msg" role="status">{walletMsg}</p>}
          </div>
          <div className="wallet-start-actions">
            <button type="button" className="btn wallet-demo-btn" onClick={chooseDemoWallet} disabled={fundBusy}>
              {fundBusy ? <><span className="spin" /> Filling 10,000 test XLM…</> : signerMode === 'demo' && balances.xlm !== null ? `Demo ready · ${balances.xlm} test XLM` : 'Use demo wallet · auto-fill 10,000'}
            </button>
            <button type="button" className="btn" onClick={connectExternal} disabled={connecting}>
              {connecting ? <><span className="spin" /> Connecting…</> : external ? `Connected ${short(external.address, 8)}` : 'Connect my wallet'}
            </button>
          </div>
        </section>
        </div>
      </header>

      <div className="ticker" aria-hidden="true">
        <div className="ticker-track">
          {[0, 1].map((n) => (
            <span key={n}>Create invoice&nbsp;&nbsp;-&nbsp;&nbsp;Buyer pays&nbsp;&nbsp;-&nbsp;&nbsp;Release after delivery&nbsp;&nbsp;-&nbsp;&nbsp;No delivery, refund&nbsp;&nbsp;-&nbsp;&nbsp;Silence pays seller&nbsp;&nbsp;-&nbsp;&nbsp;</span>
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
                Set amount and delivery window. Send buyer one message with both links. Mark delivered before or as you deliver.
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
                  <label htmlFor="c-minutes">Delivery window after payment (minutes, 10 to 43200)</label>
                  <input id="c-minutes" inputMode="numeric" value={cMinutes}
                    onChange={(e) => setCMinutes(e.target.value)} placeholder="4320" />
                  <p className="hint">Starts when buyer pays. You must mark delivered inside this window, before or as you deliver. Then buyer gets a check window (at most 24 hours) to release or refund if fake. Miss the delivery window and buyer can refund. 60 = 1 hour, 1440 = 1 day, 4320 = 3 days.</p>
                </div>
              </div>

              <div className="field">
                <label htmlFor="c-file">Digital delivery file (optional, max 5 MB)</label>
                <input id="c-file" type="file" onChange={(e) => setDigitalFile(e.target.files?.[0] ?? null)} />
                <p className="hint">
                  Selling a file? Pick it here. It is encrypted in your browser,
                  its fingerprint is committed on chain before buyer pays, and
                  you send buyer the encrypted .ddrop package with your message.
                  Buyer confirms download on chain, refund closes, then file
                  unlocks. Physical or service? Leave empty, mark delivered timeline applies.
                </p>
                {digitalFile && <p className="hint">Selected: {digitalFile.name}</p>}
              </div>

              <div className="field">
                <label htmlFor="c-pass">Release code (in the release link)</label>
                <input id="c-pass" className="mono" type={showPass ? 'text' : 'password'}
                  value={cPass} onChange={(e) => setCPass(e.target.value)}
                  placeholder="At least 8 characters" autoComplete="off" />
                <p className="hint">
                  Auto generated. It rides in the release link. Release cannot
                  work before payment, and only the buyer who paid can use it.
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

              <details className="vault-details">
                <summary>Privacy details</summary>
                <p className="hint">
                  We set up the vault for you. Each invoice gets a fresh payment
                  address and your payout address stays hidden until release.
                  Amount and timing stay public.
                </p>
              </details>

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
                    <ReceiptRow k="Delivery window" v={`${receipt.windowMins} minutes after payment to mark delivered. Then buyer check window, at most 24 hours.`} delay={420} />
                    {receipt.createTx && (
                      <ReceiptRow k="Receipt" v={receipt.createTx} copy={receipt.createTx} accent delay={490} />
                    )}
                    {receiptCode && (
                      <div className="receipt-row" style={{ animationDelay: '520ms' }}>
                        <div className="k"><span>Release code. Hidden, reveal anytime</span><CopyBtn text={receiptCode} label="Copy code" /></div>
                        <div className="v big">{showReceiptCode ? receiptCode : '••••••••••••'}</div>
                        <p className="hint">Saved only in this browser so you can get it back by tapping this invoice. Never sent to a server. Anyone using this browser can reveal it, so forget it on a shared device. Only buyer who paid can release or refund, so you cannot release it yourself.</p>
                        <div className="btn-row">
                          <button type="button" className="btn btn-small" onClick={() => setShowReceiptCode((v) => !v)}>
                            {showReceiptCode ? 'Hide code' : 'Reveal code'}
                          </button>
                          <button type="button" className="btn btn-small" onClick={() => forgetSavedCode(receipt)}>
                            Forget code on this browser
                          </button>
                        </div>
                      </div>
                    )}
                    {!receiptCode && (
                      <div className="receipt-row">
                        <p className="hint">No release code saved for this older invoice in this browser. Use the release link from when you created it. New invoices save the code here, hidden until you reveal it.</p>
                      </div>
                    )}
                    <div className="receipt-row" style={{ animationDelay: '545ms' }}>
                      <div className="k"><span>Send this one message to the buyer</span></div>
                      <pre className="packet-preview">{oneMessage}</pre>
                      <div className="btn-row" style={{ marginTop: 12 }}>
                        <CopyBtn text={oneMessage} label="Copy one message" />
                      </div>
                      {ddropUrl && (
                        <div style={{ marginTop: 12 }}>
                          <a className="btn" href={ddropUrl} download={ddropName}>Download encrypted file package</a>
                          <p className="hint">Send this .ddrop file to the buyer with the one message. It only unlocks after they pay and confirm download on chain. Confirming closes their refund.</p>
                        </div>
                      )}
                      <div className="qr-wrap" style={{ marginTop: 14 }}>
                        {qr && <img src={qr} alt="QR code for the payment link" />}
                        <div className="qr-side">QR opens the payment link. The message above has both links, payment first, release second.</div>
                      </div>
                    </div>
                  </div>
                </div>
              )}
              {receipt && (
                <div className="notice warn">
                  Send the one message above now. Mark delivered here before
                  or as you deliver, inside the delivery window. After the
                  buyer check window, silence pays you automatically.
                </div>
              )}
              {receipt && receiptCode && (
                <>
                  <MarkDeliveredBox proofText={proofText} setProofText={setProofText}
                    onMark={() => onClaim('delivered')} busy={claimBusy === 'delivered'}
                    status={chainInv?.status} deliveredAt={chainInv?.deliveredAt} />
                  {claimError && <div className="notice error" role="alert">{claimError}</div>}
                  {claimResult?.action === 'delivered' && (
                    <div className="notice ok" role="status">
                      Delivery marked. Buyer check window started, at most 24 hours.<br />
                      <span className="hash-live">{claimResult.hash}</span>
                    </div>
                  )}
                </>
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
                  <input id="p-amount" inputMode="decimal" value={pAmount} readOnly={Boolean(payInv)}
                    onChange={(e) => setPAmount(e.target.value)} placeholder="25" />
                  <select aria-label="Asset" value={pAsset} onChange={(e) => setPAsset(e.target.value as AssetCode)}>
                    <option value="XLM">XLM</option>
                    <option value="USDC">USDC</option>
                  </select>
                </div>
                <p className="hint">
                  {payInv ? 'Exact amount from the invoice. It cannot be changed here.' : 'Amount loads from the invoice.'}
                  {signerMode === 'demo' && (
                    <> Practice balance: {balances.xlm === null ? 'no test money yet' : `${balances.xlm} XLM`}
                    {balances.usdc !== null && ` · ${balances.usdc} USDC`}</>
                  )}
                </p>
              </div>

              {decodedPay?.ok && (
                <div className={`notice ${payInv?.status === 'Open' && !ownInvoice ? 'ok' : 'warn'}`} role="status">
                  {payStatusBusy && !payInv && <>Checking if this invoice is already paid…</>}
                  {payStatusError && <>{payStatusError}</>}
                  {ownInvoice && payInv?.status === 'Open' && <><strong>You created this invoice.</strong> Send the payment link to the buyer. Paying yourself is blocked.</>}
                  {payInv?.status === 'Open' && !ownInvoice && <><strong>Waiting for payment.</strong> Nobody has paid this invoice yet. Seller has {Math.round(Number(payInv.windowSecs) / 60)} minutes after you pay to mark delivered. You cannot refund instantly after paying. Refund opens if they miss that deadline, or in your check window (at most 24 hours) after they mark, if delivery is fake. Release any time after real delivery.</>}
                  {payInv?.status === 'Funded' && <><strong>Already paid. Do not pay again.</strong> Money is held safely{payInv.buyer ? <> by buyer {short(payInv.buyer, 8)}</> : ''}. {payInv.deliveredAt && payInv.releaseAfter ? <>Seller marked delivered. Buyer check deadline: {new Date(Number(payInv.releaseAfter) * 1000).toLocaleString()}. Release, or refund before then if fake. Silence then pays seller.</> : payInv.deliveryDeadline ? <>Seller must mark delivered by {new Date(Number(payInv.deliveryDeadline) * 1000).toLocaleString()}. Refund is locked until then, then opens if they missed it.</> : null}</>}
                  {payInv?.status === 'Claimed' && <><strong>Already paid and released to the seller.</strong> This invoice is finished.</>}
                  {payInv?.status === 'Refunded' && <><strong>Refunded to the buyer.</strong> This invoice is finished. Do not pay it.</>}
                  <div style={{ marginTop: 10 }}>
                    <button type="button" className="btn btn-small" onClick={refreshPayStatus} disabled={payStatusBusy}>
                      {payStatusBusy ? 'Checking…' : 'Check status again'}
                    </button>
                  </div>
                </div>
              )}
              {needsTestMoney && payInv?.status === 'Open' && !ownInvoice && (
                <div className="notice warn" role="status">
                  Your practice wallet does not have enough test money yet.
                  Tap the pay button below and we will get free test money first, then pay. One tap.
                  <div style={{ marginTop: 10 }}>
                    <button type="button" className="btn btn-small" disabled={fundBusy}
                      onClick={async () => { try { await getFreeTestMoney(pAmount); } catch (e) { setPayError(describeError(e)); } }}>
                      {fundBusy ? 'Getting test money…' : 'Get free test money now'}
                    </button>
                  </div>
                </div>
              )}

              {signerPicker}

              

              <button type="button" className="btn btn-primary" onClick={onPay}
                disabled={paying || fundBusy || !decodedPay?.ok || ownInvoice || !payInv || payInv.status !== 'Open'}>
                {paying ? <><span className="spin" /> {needsTestMoney ? 'Getting test money, then paying' : 'Paying'}</>
                  : ownInvoice ? 'You created this invoice'
                  : payInv && payInv.status !== 'Open' ? 'Already paid. Do not pay again'
                  : !payInv ? 'Checking payment status…'
                  : needsTestMoney ? `Get free test money and pay ${pAmount || '-'} ${pAsset} →`
                  : `Pay ${pAmount || '-'} ${pAsset} →`}
              </button>
              {payError && (
                <div className="notice error" role="alert">
                  {payError}
                  {needsTestMoney && (
                    <div style={{ marginTop: 10 }}>
                      <button type="button" className="btn btn-small" disabled={fundBusy}
                        onClick={async () => { try { await getFreeTestMoney(pAmount); setPayError(null); } catch (e) { setPayError(describeError(e)); } }}>
                        {fundBusy ? 'Getting test money…' : 'Get free test money'}
                      </button>
                    </div>
                  )}
                </div>
              )}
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
                <div style={{ marginTop: 18 }}>
                  <p className="hint">{packetLoaded ? 'Release details loaded from your link.' : 'Got delivery? Open the release link the seller sent, or type the code below.'}</p>
                  <details className="vault-details">
                    <summary>Type it manually instead</summary>
                    <div className="field">
                      <label htmlFor="pay-release-code">Release code</label>
                      <input id="pay-release-code" className="mono" type="password" value={clPass}
                        onChange={(e) => setClPass(e.target.value)} placeholder="e.g. velvet-harbor-cipher-1234"
                        autoComplete="off" />
                      <label htmlFor="pay-seller" style={{ marginTop: 12 }}>Seller payout address</label>
                      <input id="pay-seller" className="mono" value={clSeller}
                        onChange={(e) => setClSeller(e.target.value)} placeholder="G... from the release link"
                        spellCheck={false} autoComplete="off" />
                    </div>
                  </details>
                  <p className="hint">Only wallet that paid can release or refund. Refund opens if seller misses delivery deadline, or in check window if fake.</p>
                  <button type="button" className="btn btn-primary" onClick={() => onClaim('claim')}
                    disabled={claimBusy !== null}>
                    {claimBusy === 'claim' ? <><span className="spin" /> Releasing</> : 'Release payment →'}
                  </button>
                  <MarkDeliveredBox proofText={proofText} setProofText={setProofText}
                onMark={() => onClaim('delivered')} busy={claimBusy === 'delivered'}
                status={chainInv?.status} deliveredAt={chainInv?.deliveredAt} />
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
                Timeline: seller marks delivered by the delivery deadline,
                buyer checks, then releases or refunds if fake. Seller
                misses the deadline, buyer refunds.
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
              {chainInv && (
                <div className="notice" role="status">
                  {chainInv.status === 'Open' && <><strong>Not paid yet.</strong> Release and refund open after the buyer pays.</>}
                  {chainInv.status === 'Funded' && <><strong>Paid. Money is held safely.</strong>{chainInv.deliveredAt ? <> Seller marked delivered{chainInv.hasProof ? ' with proof hash' : ''}. Buyer check deadline: {chainInv.releaseAfter && <>{new Date(Number(chainInv.releaseAfter) * 1000).toLocaleString()}.</>} Refund before then if fake, silence after pays seller.</> : <> Seller has not marked delivered yet. Delivery deadline: {chainInv.deliveryDeadline && <>{new Date(Number(chainInv.deliveryDeadline) * 1000).toLocaleString()}.</>} Refund is locked until that deadline, then opens if seller missed it.</>}</>}
                  {chainInv.status === 'Claimed' && <><strong>Finished.</strong> Seller has been paid.</>}
                  {chainInv.status === 'Refunded' && <><strong>Finished.</strong> Buyer has been refunded.</>}
                </div>
              )}
              <p className="hint">{packetLoaded ? 'Release details loaded from your link.' : 'Release link fills code and payout for you. Manual entry is below.'}</p>
              <details className="vault-details">
                <summary>Type it manually instead</summary>
                <div className="field">
                  <label htmlFor="cl-pass">Release code</label>
                  <input id="cl-pass" className="mono" type="password" value={clPass}
                    onChange={(e) => setClPass(e.target.value)} placeholder="e.g. velvet-harbor-cipher-1234"
                    autoComplete="off" />
                </div>
                <div className="field">
                  <label htmlFor="cl-seller">Seller payout address</label>
                  <input id="cl-seller" className="mono" value={clSeller}
                    onChange={(e) => setClSeller(e.target.value)} placeholder="G... from the release link"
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
              </details>

              {(chainInv?.fileHash || dlPkg) && (
                <div className="mark-box">
                  <h4>Digital delivery</h4>
                  <p>
                    Pick the encrypted .ddrop package seller sent. Confirming
                    download records it on chain and closes refund, then the
                    file unlocks here. Only confirm when you are ready to
                    receive it. {chainInv?.downloadedAt ? 'Download already confirmed, refund closed.' : ''}
                  </p>
                  <input type="file" accept=".ddrop,application/json" aria-label="Encrypted file package"
                    onChange={async (e) => {
                      const f = e.target.files?.[0]; if (!f) return;
                      try { setDlPkg(JSON.parse(await f.text()) as DdropPackage); setDlMsg(null); }
                      catch { setDlMsg('That is not a valid .ddrop package.'); }
                    }} />
                  {dlPkg && <p className="hint">Package: {dlPkg.name}</p>}
                  <button type="button" className="btn btn-primary" style={{ width: 'auto', marginTop: 12 }}
                    onClick={onDownloadFile} disabled={dlBusy || !dlPkg || chainInv?.status !== 'Funded'}>
                    {dlBusy ? <><span className="spin" /> Unlocking</> : chainInv?.downloadedAt ? 'Download file again' : 'Confirm download and unlock file'}
                  </button>
                  {dlMsg && <div className="notice" role="status">{dlMsg}</div>}
                </div>
              )}
              <BearerWarning context="claim" />
              {signerPicker}

              <div className="how" aria-label="Release choices">
                <div>
                  <h4>Got your delivery?</h4>
                  <p>Buyer only. Pays the seller now.</p>
                  <button type="button" className="btn btn-primary" style={{ width: 'auto' }}
                    onClick={() => onClaim('claim')}
                    disabled={claimBusy !== null || chainInv?.status !== 'Funded'}>
                    {claimBusy === 'claim' ? <><span className="spin" /> Releasing</> : 'Release to seller'}
                  </button>
                </div>
                <div>
                  <h4>Nothing arrived?</h4>
                  <p>
                    Refund opens in two cases only: seller misses the
                    delivery deadline with no mark, or seller marked
                    delivered and it is fake, inside your check window.
                    Before that refund is locked, so nobody can pay,
                    receive goods, and instantly refund.
                  </p>
                  <button type="button" className="btn" onClick={() => onClaim('refund')}
                    disabled={claimBusy !== null || chainInv?.status !== 'Funded'
                      || Boolean(chainInv?.downloadedAt) || (chainInv?.deliveredAt
                        ? Boolean(chainInv.releaseAfter && Number(chainInv.releaseAfter) * 1000 <= Date.now())
                        : Boolean(chainInv?.deliveryDeadline && Number(chainInv.deliveryDeadline) * 1000 > Date.now()))}>
                    {claimBusy === 'refund' ? <><span className="spin" /> Refunding</> : 'Refund me'}
                  </button>
                </div>
                <div>
                  <h4>Check window passed?</h4>
                  <p>Only after seller marked delivered and buyer stayed silent through the check window. Anyone can tap this then.</p>
                  <button type="button" className="btn" onClick={() => onClaim('auto')}
                    disabled={claimBusy !== null || chainInv?.status !== 'Funded' || !chainInv?.deliveredAt
                      || !chainInv?.releaseAfter || Number(chainInv.releaseAfter) * 1000 > Date.now()}>
                    {claimBusy === 'auto' ? <><span className="spin" /> Paying seller</> : 'Pay seller after check window'}
                  </button>
                </div>
              </div>
              <MarkDeliveredBox proofText={proofText} setProofText={setProofText}
                onMark={() => onClaim('delivered')} busy={claimBusy === 'delivered'}
                status={chainInv?.status} deliveredAt={chainInv?.deliveredAt} />
              {claimError && <div className="notice error" role="alert">{claimError}</div>}
              {claimResult && (
                <div className="notice ok" role="status">
                  {claimResult.action === 'claim' || claimResult.action === 'auto' ? 'Seller paid' : claimResult.action === 'refund' ? 'Refunded to buyer' : claimResult.action === 'delivered' ? 'Delivery marked. Buyer check window started' : 'Done'}.<br />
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
              <p>Seller sets amount and window, sends buyer one message with payment and release links.</p>
            </div>
            <div>
              
              <h4>2 · Pay</h4>
              <p>Buyer pays the link. Money is held safely, tagged with the invoice number.</p>
            </div>
            <div>
              
              <h4>3 · Release</h4>
              <p>Seller marks delivered by deadline, buyer checks, releases or refunds if fake. Missed deadline, buyer refunds.</p>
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
              <p><strong>Testnet demo.</strong> No real money.</p>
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
              <button type="button" className="btn" disabled={fundBusy || (balances.xlm !== null && Number(balances.xlm) >= 100)}
                onClick={async () => {
                  setWalletMsg(null);
                  try { await getFreeTestMoney(); } catch (e) { setWalletMsg(describeError(e)); }
                }}>
                {fundBusy ? <><span className="spin" /> Getting test money</>
                  : balances.xlm !== null && Number(balances.xlm) >= 100 ? 'You have enough test money'
                  : 'Get free test money'}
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
            <p className="hint">Friendbot sends a fixed 10,000 fake test XLM. It is not real money or real supply. We only ask when your balance is low, so repeated taps do not keep adding 10,000.</p>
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
            <p className="panel-sub">Invoices you made in this browser. Tap one to open your seller view: reveal your release code and mark delivered there. Codes stay in this browser only, hidden until you reveal them.</p>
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
                <span className="note">{inv.code ? 'Release code saved here, tap to reveal' : 'No code saved for this older invoice'}</span>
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
