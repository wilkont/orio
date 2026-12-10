import { bindBaseWalletFeeBasis } from '../../services/control-foundation/src/base-network-fees.ts';
import { chainObject } from '../../services/control-foundation/src/chain-evidence.ts';
import { validateGasQuote } from '../../services/control-foundation/src/gas-policy.ts';
import { dispatchIdentityQuery,verifyDispatchIdentity } from '../../services/control-foundation/src/base-wallet-dispatch-access.ts';
import { readHostedBaseWalletAdmissionArchive } from './base-wallet-live-admission.mjs';
import { hostedBaseWalletDispatchLookup,readDispatchProof } from './base-wallet-dispatch-recovery.mjs';

const digest=/^(?!0{64}$)[a-f0-9]{64}(?![\s\S])/;

/** Load the exact archived proof and the committed quote before entering the
 * private wallet gas issuer or stager. No active dispatch or SQL write. */
export async function withHostedBaseWalletGasEvidence(input,{connectRead,archiveClient},use){
 const {recovery,reference,archiveScope,bundler,legacyPricing}=structuredClone({
  recovery:input.recovery,reference:input.reference,archiveScope:input.archiveScope,bundler:input.bundler,legacyPricing:input.legacyPricing,
 });
 if(reference?.sha256!==recovery?.binding?.reportSha256||reference?.versionId!==recovery?.binding?.archiveVersion||
    !digest.test(archiveScope?.contractSetDigest)||recovery?.first?.sourceId!==archiveScope?.firstProvider||
    recovery?.second?.sourceId!==archiveScope?.secondProvider||archiveScope.firstProvider===archiveScope.secondProvider)
  throw Error('Wallet gas inputs differ from the bound archive and provider scope');

 const proofBytes=await readHostedBaseWalletAdmissionArchive(reference,archiveScope,{client:archiveClient});
 try{
  const bound={...recovery,proofBytes,expectedProofSha256:reference.sha256,expectedContractSetDigest:archiveScope.contractSetDigest};
  const {facts,firstProvider,secondProvider}=readDispatchProof(bound);
  const lookup=hostedBaseWalletDispatchLookup(bound);
  if(firstProvider!==archiveScope.firstProvider||secondProvider!==archiveScope.secondProvider)
   throw Error('Wallet gas proof differs from the approved provider pair');
  const archive=chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(proofBytes)));
  const pricing=chainObject(Object.hasOwn(archive,'pricing')?archive.pricing:legacyPricing);
  const {walletActionDigest,feeBasisDigest}=pricing;
  if(Object.keys(pricing).length!==2||![walletActionDigest,feeBasisDigest].every(value=>typeof value==='string'&&digest.test(value)))
   throw Error('Wallet proof lacks exact pricing commitments');

  const client=await connectRead();
  let quote,authorizationDigest;
  try{
   await client.query('BEGIN READ ONLY');
   const {rows:[identity]}=await client.query(dispatchIdentityQuery);
   verifyDispatchIdentity(identity,'orio_base_wallet_dispatch_reader');
   const {rows}=await client.query('SELECT orio_gas.read_hosted_base_wallet_settlement_quote($1::jsonb) AS reservation',[JSON.stringify(lookup)]);
   if(rows.length!==1)throw Error('Wallet settlement requires one bound quote');
   ({quote,authorizationDigest}=chainObject(rows[0]?.reservation));
   validateGasQuote(quote,quote.estimatedAt);
   if(quote.digest!==facts.quoteDigest||quote.transactionId!==facts.transactionId||quote.ownerRef!==facts.sender||
      quote.operations.length!==1||quote.operations[0].operationId!==facts.operationId||quote.operations[0].callDigest!==facts.callDigest||
      authorizationDigest!==facts.authorizationDigest||quote.actionDigest!==bindBaseWalletFeeBasis(walletActionDigest,feeBasisDigest))
    throw Error('Archived wallet pricing differs from the committed quote');
  }finally{
   try{await client.query('ROLLBACK');}finally{client.release();}
  }
  return await use({recovery:bound,reservation:{quote,authorizationDigest,walletActionDigest,feeBasisDigest},
   authority:input.authority,bundler});
 }finally{proofBytes.fill(0);}
}
