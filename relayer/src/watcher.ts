#!/usr/bin/env node
/** Auto-release watcher: reads watchlist JSON [{contract,invoiceId,seller}],
 * calls auto_release_invoice when deadline passed. Permissionless on chain;
 * signer only pays fee. Run on schedule: cron every 10 min or GitHub Actions.
 * Env: DEAD_DROP_WATCHER_SECRET, DEAD_DROP_WATCHLIST (path), DEAD_DROP_RPC_URL */
import fs from "node:fs";
import { Address, BASE_FEE, Keypair, Networks, Operation, TransactionBuilder, nativeToScVal, rpc, scValToNative } from "@stellar/stellar-sdk";
const secret=process.env.DEAD_DROP_WATCHER_SECRET||process.env.DEAD_DROP_ADMIN_SECRET;
if(!secret){console.error("Set DEAD_DROP_WATCHER_SECRET");process.exit(1);}
const kp=Keypair.fromSecret(secret);
const server=new rpc.Server(process.env.DEAD_DROP_RPC_URL||"https://soroban-testnet.stellar.org");
const list=JSON.parse(fs.readFileSync(process.env.DEAD_DROP_WATCHLIST||"watchlist.json","utf8"));
async function invoke(contract:string,fn:string,args:any[],simulate=false){
 const acc=await server.getAccount(kp.publicKey());
 const tx=new TransactionBuilder(acc,{fee:"1000000",networkPassphrase:Networks.TESTNET})
  .addOperation(Operation.invokeContractFunction({contract,function:fn,args})).setTimeout(120).build();
 if(simulate){const sim=await server.simulateTransaction(tx);if(rpc.Api.isSimulationError(sim))throw new Error(sim.error);return sim.result?scValToNative(sim.result.retval):null;}
 const prepared=await server.prepareTransaction(tx);prepared.sign(kp);
 const r=await server.sendTransaction(prepared);if(r.status==="ERROR")throw new Error(JSON.stringify(r));
 for(let i=0;i<30;i++){await new Promise(x=>setTimeout(x,2000));const g=await server.getTransaction(r.hash);if(g.status==="SUCCESS")return r.hash;if(g.status==="FAILED")throw new Error("tx failed "+r.hash);}
 throw new Error("timeout "+r.hash);
}
for(const w of list){
 try{
  const inv:any=await invoke(w.contract,"get_invoice",[nativeToScVal(BigInt(w.invoiceId),{type:"u64"})],true);
  const status=Array.isArray(inv.status)?inv.status[0]:inv.status;
  const due=inv.delivered_at&&inv.release_after&&Number(inv.release_after)<=Math.floor(Date.now()/1000);
  if(status==="Funded"&&due){const h=await invoke(w.contract,"auto_release_invoice",[nativeToScVal(BigInt(w.invoiceId),{type:"u64"}),new Address(w.seller).toScVal()]);console.log(JSON.stringify({invoiceId:w.invoiceId,autoReleased:h}));}
  else console.log(JSON.stringify({invoiceId:w.invoiceId,status,due:!!due}));
 }catch(e){console.error(JSON.stringify({invoiceId:w.invoiceId,error:String(e)}));}
}
