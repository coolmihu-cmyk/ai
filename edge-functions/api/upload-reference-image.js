const MAX_IMAGE_BYTES=20*1024*1024;
const ALLOWED_TYPES=new Map([['image/png','png'],['image/jpeg','jpg'],['image/webp','webp']]);
const encoder=new TextEncoder();
const toHex=buffer=>Array.from(new Uint8Array(buffer),byte=>byte.toString(16).padStart(2,'0')).join('');
const sha1=async value=>toHex(await crypto.subtle.digest('SHA-1',encoder.encode(value)));
const sha256=async value=>toHex(await crypto.subtle.digest('SHA-256',value));
async function hmacSha1(key,value){const cryptoKey=await crypto.subtle.importKey('raw',encoder.encode(key),{name:'HMAC',hash:'SHA-1'},false,['sign']);return toHex(await crypto.subtle.sign('HMAC',cryptoKey,encoder.encode(value)))}
function json(data,status=200){return new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'}})}
function historyToken(request){const token=request.headers.get('X-History-Key')||'';return /^[a-f0-9]{64}$/i.test(token)?token.toLowerCase():null}
function readConfig(env){const required=['COS_SECRET_ID','COS_SECRET_KEY','COS_BUCKET','COS_REGION','COS_PUBLIC_BASE_URL'];const missing=required.filter(name=>!env?.[name]);if(missing.length)throw new Error('归档服务尚未配置：'+missing.join('、'));return Object.fromEntries(required.map(name=>[name,String(env[name]).trim()]))}
function canonicalHeaderValue(value){return encodeURIComponent(String(value).trim().replace(/\s+/g,' '))}
async function cosAuthorization({secretId,secretKey,keyTime,method,pathname,headers}){const normalized=Object.entries(headers).map(([name,value])=>[name.toLowerCase(),canonicalHeaderValue(value)]).sort(([a],[b])=>a.localeCompare(b));const headerList=normalized.map(([name])=>name).join(';');const httpHeaders=normalized.map(([name,value])=>name+'='+value).join('&');const httpString=method.toLowerCase()+'\n'+pathname+'\n\n'+httpHeaders+'\n';const signKey=await hmacSha1(secretKey,keyTime);const stringToSign='sha1\n'+keyTime+'\n'+await sha1(httpString)+'\n';const signature=await hmacSha1(signKey,stringToSign);return 'q-sign-algorithm=sha1&q-ak='+encodeURIComponent(secretId)+'&q-sign-time='+keyTime+'&q-key-time='+keyTime+'&q-header-list='+headerList+'&q-url-param-list=&q-signature='+signature}
function makeObjectKey(extension,token,contentHash){return 'references/key-'+token+'/v2-'+contentHash+'.'+extension}
async function checkObject(config,key,expectedHash){
  const host=config.COS_BUCKET+'.cos.'+config.COS_REGION+'.myqcloud.com',pathname='/'+key,now=Math.floor(Date.now()/1000),keyTime=now+';'+(now+900);
  const authorization=await cosAuthorization({secretId:config.COS_SECRET_ID,secretKey:config.COS_SECRET_KEY,keyTime,method:'GET',pathname,headers:{host}});
  const response=await fetch('https://'+host+pathname,{headers:{Authorization:authorization}});
  if(response.status===404)return false;
  if(!response.ok)throw new Error('无法检查参考图存储（HTTP '+response.status+'）。');
  let bytes;try{bytes=await readImageStream(response)}catch(error){if(/没有收到参考图片|超过 20MB/.test(error?.message||''))return false;throw error}
  return await sha256(bytes)===expectedHash;
}
async function readImageStream(request){
  if(!request.body)throw new Error('没有收到参考图片。');
  const reader=request.body.getReader(),chunks=[];let size=0;
  try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>MAX_IMAGE_BYTES){await reader.cancel();throw new Error('图片超过 20MB，无法上传。')}chunks.push(new Uint8Array(value))}}finally{reader.releaseLock()}
  if(!size)throw new Error('没有收到参考图片。');
  const content=new Uint8Array(size);let offset=0;for(const chunk of chunks){content.set(chunk,offset);offset+=chunk.byteLength}return content;
}
export async function onRequestOptions(){return new Response(null,{status:204,headers:{'Allow':'GET, POST, OPTIONS'}})}
export async function onRequestGet(context){
  try{
    const origin=context.request.headers.get('Origin'),site=context.request.headers.get('Sec-Fetch-Site');
    if(origin&&origin!=='https://pic.supmihu.cn'||site&&site!=='same-origin')return json({error:'不允许跨站查询参考图。'},403);
    const token=historyToken(context.request);if(!token)throw new Error('请先保存 API Key。');
    const params=new URL(context.request.url).searchParams,hash=params.get('sha256')||'',type=params.get('type')||'',extension=ALLOWED_TYPES.get(type);
    if(!/^[a-f0-9]{64}$/.test(hash)||!extension)throw new Error('参考图指纹或格式无效。');
    const config=readConfig(context.env),base=makeObjectKey(extension,token,hash);
    for(const key of [base,base.replace('/v2-','/v3-')]){
      if(await checkObject(config,key,hash))return json({found:true,url:config.COS_PUBLIC_BASE_URL.replace(/\/+$/,'')+'/'+key,contentType:type});
    }
    return json({found:false});
  }catch(error){console.error('reference-lookup',error);return json({error:'参考图检查失败，请稍后重试。'},503)}
}
export async function onRequestPost(context){
  try{
    if(context.request.headers.get('Origin')!=='https://pic.supmihu.cn')return json({error:'不允许跨站上传参考图。'},403);
    const token=historyToken(context.request);if(!token)throw new Error('请先在设置中保存 API Key 后再上传参考图。');
    const rawType=(context.request.headers.get('content-type')||'').split(';')[0].trim().toLowerCase();
    let contentType,content;
    if(ALLOWED_TYPES.has(rawType)){contentType=rawType;content=await readImageStream(context.request)}
    else if(rawType==='multipart/form-data'){
      const form=await context.request.formData(),file=form.get('file');
      if(!file||typeof file.arrayBuffer!=='function')throw new Error('没有收到参考图片。');
      contentType=(file.type||'').toLowerCase();if(file.size>MAX_IMAGE_BYTES)throw new Error('图片超过 20MB，无法上传。');content=await file.arrayBuffer();
    }else throw new Error('仅支持 PNG、JPG 或 WebP 图片。');
    const extension=ALLOWED_TYPES.get(contentType);
    if(!extension)throw new Error('仅支持 PNG、JPG 或 WebP 图片。');
    const bytes=new Uint8Array(content.buffer||content,content.byteOffset||0,content.byteLength);
    const png=[137,80,78,71,13,10,26,10].every((value,index)=>bytes[index]===value);
    const jpeg=bytes[0]===255&&bytes[1]===216&&bytes[2]===255;
    const webp=bytes.length>=12&&String.fromCharCode(...bytes.slice(0,4))==='RIFF'&&String.fromCharCode(...bytes.slice(8,12))==='WEBP';
    if(!(contentType==='image/png'&&png||contentType==='image/jpeg'&&jpeg||contentType==='image/webp'&&webp))throw new Error('参考图数据无效，请重新选择图片。');
    const contentHash=await sha256(content),config=readConfig(context.env),host=config.COS_BUCKET+'.cos.'+config.COS_REGION+'.myqcloud.com',now=Math.floor(Date.now()/1000),keyTime=now+';'+(now+900);
    const headers={'cache-control':'public, max-age=31536000, immutable','content-type':contentType,'host':host,'x-cos-forbid-overwrite':'true'};
    let objectKey=makeObjectKey(extension,token,contentHash),deduplicated=false;
    for(let attempt=0;attempt<2;attempt++){
      const pathname='/'+objectKey,authorization=await cosAuthorization({secretId:config.COS_SECRET_ID,secretKey:config.COS_SECRET_KEY,keyTime,method:'PUT',pathname,headers});
      const upload=await fetch('https://'+host+pathname,{method:'PUT',headers:{Authorization:authorization,'Cache-Control':headers['cache-control'],'Content-Type':contentType,'x-cos-forbid-overwrite':'true'},body:bytes.slice().buffer});
      if(upload.ok)break;
      if(![409,412].includes(upload.status))throw new Error('COS 写入失败（HTTP '+upload.status+'）。');
      if(await checkObject(config,objectKey,contentHash)){deduplicated=true;break}
      if(attempt===1)throw new Error('参考图存储冲突，请重试。');
      objectKey=objectKey.replace('/v2-','/v3-');
    }
    if(!deduplicated&&!await checkObject(config,objectKey,contentHash))throw new Error('参考图上传后校验失败，请重试。');
    return json({url:config.COS_PUBLIC_BASE_URL.replace(/\/+$/,'')+'/'+objectKey,key:objectKey,contentType,deduplicated});
  }catch(error){console.error('upload-reference-image',error);return json({error:error instanceof Error?error.message:'参考图上传失败。'},400)}
}
