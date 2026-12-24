import { useEffect, useRef, useState } from 'react';

/**
 * The drop, drawn literally: dozens of W-address threads converge into one
 * sealed envelope held by the escrow contract; ledger particles travel the
 * threads inward. Matte hairlines on obsidian, one acid seal. Nothing glows.
 *
 * Performance contract: three is dynamically imported, DPR capped, RAF pauses
 * offscreen / on tab hide, reduced-motion renders a single static frame, and
 * any WebGL failure leaves the SVG fallback of the same motif in place.
 */
export default function DropScene() {
  const hostRef = useRef<HTMLDivElement>(null);
  const [live, setLive] = useState(false);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;
    let cleanup: (() => void) | undefined;

    (async () => {
      let THREE: typeof import('three');
      try {
        THREE = await import('three');
      } catch {
        return; // fallback SVG stays
      }
      if (disposed) return;

      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      let renderer: import('three').WebGLRenderer;
      try {
        renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: 'low-power' });
      } catch {
        return; // no WebGL: fallback SVG stays
      }
      renderer.setClearColor(0x09090b, 1);
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
      host.appendChild(renderer.domElement);
      setLive(true);

      const scene = new THREE.Scene();
      scene.fog = new THREE.Fog(0x09090b, 9, 16);
      const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 60);
      camera.position.set(0, 0.35, 9.2);

      const root = new THREE.Group();
      scene.add(root);

      /* ---- the sealed envelope (the vault) ---- */
      const vault = new THREE.Group();
      const VW = 2.9, VH = 1.95; // envelope width / height
      const body = new THREE.Mesh(
        new THREE.PlaneGeometry(VW, VH),
        new THREE.MeshBasicMaterial({ color: 0x131316 }),
      );
      vault.add(body);
      const hair = (pts: [number, number, number][], color = 0xf4f4f5, opacity = 0.85) => {
        const g = new THREE.BufferGeometry().setFromPoints(pts.map((p) => new THREE.Vector3(...p)));
        return new THREE.Line(g, new THREE.LineBasicMaterial({ color, transparent: true, opacity }));
      };
      const z = 0.012;
      // border
      vault.add(hair([[-VW / 2, -VH / 2, z], [VW / 2, -VH / 2, z], [VW / 2, VH / 2, z], [-VW / 2, VH / 2, z], [-VW / 2, -VH / 2, z]]));
      // flap: top corners fold to the seal at centre
      vault.add(hair([[-VW / 2, VH / 2, z], [0, 0.08, z], [VW / 2, VH / 2, z]], 0xf4f4f5, 0.55));
      vault.add(hair([[-VW / 2, -VH / 2, z], [0, 0.08, z]], 0xf4f4f5, 0.28));
      vault.add(hair([[VW / 2, -VH / 2, z], [0, 0.08, z]], 0xf4f4f5, 0.28));
      // the seal: the one acid element in the scene — verified / locked
      const seal = new THREE.Mesh(
        new THREE.PlaneGeometry(0.17, 0.17),
        new THREE.MeshBasicMaterial({ color: 0xd4ff00 }),
      );
      seal.position.set(0, 0.08, z + 0.01);
      seal.rotation.z = Math.PI / 4;
      vault.add(seal);
      // depth shell behind, offset — a second slip in the stack
      const shell = hair(
        [[-VW / 2, -VH / 2, -0.34], [VW / 2, -VH / 2, -0.34], [VW / 2, VH / 2, -0.34], [-VW / 2, VH / 2, -0.34], [-VW / 2, -VH / 2, -0.34]],
        0xf4f4f5, 0.22,
      );
      shell.position.set(0.22, -0.18, 0);
      vault.add(shell);
      vault.position.set(1.55, 0.1, 0);
      root.add(vault);

      /* ---- W-address threads converging into the seal ---- */
      const target = new THREE.Vector3(1.55, 0.18, 0);
      const curves: import('three').CubicBezierCurve3[] = [];
      const threadGroup = new THREE.Group();
      // deterministic pseudo-random so the composition is art-directed, not noise
      let seed = 42;
      const rnd = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };
      const THREADS = 46;
      for (let i = 0; i < THREADS; i++) {
        const side = rnd();
        const ox = -5.4 + rnd() * 2.2;
        const oy = (side - 0.5) * 5.6;
        const oz = (rnd() - 0.5) * 2.6;
        const c1 = new THREE.Vector3(ox + 1.8 + rnd() * 1.4, oy * 0.82, oz * 0.7);
        const c2 = new THREE.Vector3(target.x - 1.7 - rnd() * 0.9, target.y + oy * 0.22, oz * 0.25);
        const curve = new THREE.CubicBezierCurve3(new THREE.Vector3(ox, oy, oz), c1, c2, target.clone());
        curves.push(curve);
        const pts = curve.getPoints(48);
        const g = new THREE.BufferGeometry().setFromPoints(pts);
        const grey = 0.32 + rnd() * 0.5;
        const line = new THREE.Line(g, new THREE.LineBasicMaterial({
          color: new THREE.Color(grey, grey, grey + 0.02),
          transparent: true, opacity: 0.1 + rnd() * 0.26,
        }));
        threadGroup.add(line);
        // origin tick: each thread starts at an address
        const tick = new THREE.Mesh(
          new THREE.PlaneGeometry(0.055, 0.055),
          new THREE.MeshBasicMaterial({ color: 0x8b8b93, transparent: true, opacity: 0.75 }),
        );
        tick.position.set(ox, oy, oz);
        threadGroup.add(tick);
      }
      root.add(threadGroup);

      /* ---- ledger particles travelling the threads ---- */
      const P = 170;
      const pPos = new Float32Array(P * 3);
      const pMeta = Array.from({ length: P }, (_, i) => ({
        curve: curves[i % curves.length],
        t: rnd(),
        speed: 0.028 + rnd() * 0.05,
      }));
      const pGeo = new THREE.BufferGeometry();
      pGeo.setAttribute('position', new THREE.BufferAttribute(pPos, 3));
      const points = new THREE.Points(pGeo, new THREE.PointsMaterial({
        color: 0xd7d7dc, size: 0.062, sizeAttenuation: true,
        transparent: true, opacity: 0.85, depthWrite: false,
      }));
      root.add(points);

      /* ---- ledger floor: hairline grid fading into fog ---- */
      const grid = new THREE.GridHelper(26, 52, 0x2a2a2e, 0x1a1a1d);
      (grid.material as import('three').Material).transparent = true;
      (grid.material as import('three').Material).opacity = 0.5;
      grid.position.y = -2.35;
      root.add(grid);

      /* ---- interaction state ---- */
      let px = 0, py = 0, tx = 0, ty = 0; // pointer parallax (lerped)
      const onPointer = (e: PointerEvent) => {
        tx = (e.clientX / window.innerWidth - 0.5) * 2;
        ty = (e.clientY / window.innerHeight - 0.5) * 2;
      };
      window.addEventListener('pointermove', onPointer, { passive: true });

      const resize = () => {
        const w = host.clientWidth || 1;
        const h = host.clientHeight || 1;
        renderer.setSize(w, h);
        camera.aspect = w / h;
        // mobile: pull back and centre the vault; desktop: vault owns the right
        const mobile = w < 720;
        camera.position.z = mobile ? 11.5 : 9.2;
        root.scale.setScalar(mobile ? 0.72 : 1);
        root.position.x = mobile ? -0.8 : 0;
        root.position.y = mobile ? 1.72 : 0;
        camera.updateProjectionMatrix();
      };
      resize();
      const ro = new ResizeObserver(resize);
      ro.observe(host);

      const tmp = new THREE.Vector3();
      let raf = 0;
      let running = false;
      let last = performance.now();
      const frame = (now: number) => {
        if (!running) return;
        const dt = Math.min(0.05, (now - last) / 1000);
        last = now;
        const t = now / 1000;
        px += (tx - px) * 0.04;
        py += (ty - py) * 0.04;
        const scroll = Math.min(1, window.scrollY / Math.max(1, window.innerHeight));
        root.rotation.y = -0.16 + px * 0.14 + scroll * 0.35;
        root.rotation.x = py * 0.05 - scroll * 0.08;
        vault.position.y = 0.1 + Math.sin(t * 0.55) * 0.055;
        vault.rotation.z = Math.sin(t * 0.32) * 0.012;
        seal.rotation.z = Math.PI / 4 + Math.sin(t * 0.8) * 0.06;
        for (let i = 0; i < P; i++) {
          const m = pMeta[i];
          m.t += m.speed * dt * (1 + scroll * 1.6);
          if (m.t > 1) m.t -= 1;
          m.curve.getPoint(m.t, tmp);
          // threads end at the seal; follow the vault's idle bob near arrival
          tmp.y += (vault.position.y - 0.1) * m.t * m.t;
          pPos[i * 3] = tmp.x; pPos[i * 3 + 1] = tmp.y; pPos[i * 3 + 2] = tmp.z;
        }
        (pGeo.attributes.position as import('three').BufferAttribute).needsUpdate = true;
        renderer.render(scene, camera);
        raf = requestAnimationFrame(frame);
      };
      const start = () => {
        if (running || reduced) return;
        running = true;
        last = performance.now();
        raf = requestAnimationFrame(frame);
      };
      const stop = () => { running = false; cancelAnimationFrame(raf); };

      if (reduced) {
        // one composed static frame: particles mid-thread
        for (let i = 0; i < P; i++) {
          pMeta[i].curve.getPoint(pMeta[i].t, tmp);
          pPos[i * 3] = tmp.x; pPos[i * 3 + 1] = tmp.y; pPos[i * 3 + 2] = tmp.z;
        }
        root.rotation.y = -0.16;
        renderer.render(scene, camera);
      } else {
        const io = new IntersectionObserver(
          (entries) => { entries[0].isIntersecting && !document.hidden ? start() : stop(); },
          { threshold: 0.02 },
        );
        io.observe(host);
        const onVis = () => { document.hidden ? stop() : start(); };
        document.addEventListener('visibilitychange', onVis);
        cleanup = () => { io.disconnect(); document.removeEventListener('visibilitychange', onVis); };
        start();
      }

      const innerCleanup = cleanup;
      cleanup = () => {
        stop();
        innerCleanup?.();
        ro.disconnect();
        window.removeEventListener('pointermove', onPointer);
        scene.traverse((o) => {
          const mesh = o as import('three').Mesh;
          mesh.geometry?.dispose?.();
          const mat = (mesh as { material?: import('three').Material | import('three').Material[] }).material;
          if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
          else mat?.dispose?.();
        });
        renderer.dispose();
        renderer.domElement.remove();
      };
      if (disposed) cleanup();
    })();

    return () => { disposed = true; cleanup?.(); };
  }, []);

  return (
    <div ref={hostRef} className="drop-scene" aria-hidden="true">
      {!live && (
        <svg className="drop-scene-fallback" viewBox="0 0 800 520" preserveAspectRatio="xMidYMid slice" focusable="false">
          {Array.from({ length: 22 }, (_, i) => {
            const y = 24 + i * 22;
            return (
              <path key={i} d={`M0 ${y} C 260 ${y}, 430 ${260 + (y - 260) * 0.22}, 588 252`}
                fill="none" stroke="#f4f4f5" strokeOpacity={0.1 + (i % 5) * 0.05} />
            );
          })}
          <rect x="470" y="172" width="236" height="160" fill="#131316" stroke="#f4f4f5" strokeOpacity="0.85" />
          <path d="M470 172 L588 262 L706 172" fill="none" stroke="#f4f4f5" strokeOpacity="0.55" />
          <path d="M470 332 L588 262 M706 332 L588 262" fill="none" stroke="#f4f4f5" strokeOpacity="0.28" />
          <rect x="580" y="254" width="16" height="16" fill="#D4FF00" transform="rotate(45 588 262)" />
        </svg>
      )}
    </div>
  );
}
