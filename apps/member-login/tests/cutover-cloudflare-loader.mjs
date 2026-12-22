export async function resolve(specifier,context,next){
 if(specifier==='cloudflare:workers') return {url:'data:text/javascript,export const env = {};',shortCircuit:true};
 try{return await next(specifier,context);}catch(e){if(specifier.startsWith('.')&&!/\.[a-z]+$/i.test(specifier))return next(specifier+'.ts',context);throw e;}
}
