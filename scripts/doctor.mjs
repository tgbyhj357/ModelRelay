import {detectClients} from '../native-clients.mjs';
import {findPdfInfo} from '../board-pdf.mjs';
console.log('ModelRelay · '+process.platform+' '+process.arch+' · Node '+process.versions.node);
console.log('Only detection status is shown. No prompts will be sent.');
for(const cli of await detectClients())console.log(cli.available?'[found]':'[ --- ]',cli.name);
for(const [name,check] of Object.entries({
  'PDF metadata':()=>findPdfInfo(), 'PDF text':()=>findPdfInfo(true),
  'Canvas':()=>import('@napi-rs/canvas'), 'PSD':()=>import('ag-psd'), 'PNG':()=>import('pngjs')
})){
  try{await check();console.log('[found]',name)}
  catch{console.log('[ --- ]',name)}
}
