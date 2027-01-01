import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
const base='https://scoutconnect.pages.dev'
const pages={
 '/':['Scout Connect — Strangers Today. Scouts Forever.','Anonymous Scout chat for Rover Scouts: Meet a Scout 1:1 or join a Campfire Circle of five. No account, no public profile.','<h1>Strangers Today. Scouts Forever.</h1><p>Anonymous chat for Scouts and Rover Scouts. Meet a Scout one-to-one, or join a Campfire Circle group of five.</p>'],
 '/about':['About Scout Connect','Scout Connect is an anonymous chat site for Scouts and Rover Scouts: 1:1 Meet a Scout and five-member Campfire Circle.','<h1>About Scout Connect</h1><p>Scout Connect helps Scouts and Rover Scouts meet anonymously — no account, no public profile, no real name needed.</p>'],
 '/how-it-works':['How It Works — Scout Connect','Pick Meet a Scout or Campfire Circle, confirm the rules, pass one quick check and start anonymous Scout chat.','<h1>How It Works</h1><p>Choose 1:1 chat or a five-member Campfire Circle, confirm the rules, and start chatting anonymously.</p>'],
 '/safety':['Safety — Scout Connect','How Scout Connect keeps anonymous Scout chat safer: pseudonyms, age separation, report, block and leave in every chat.','<h1>Safety</h1><p>Pseudonyms only, age groups separate, and Report, Block and Leave in every chat.</p>'],
 '/guidelines':['Community Guidelines — Scout Connect','Scout Connect community rules: be kind, stay anonymous, no personal details, no spam or impersonation.','<h1>Community Guidelines</h1><p>Be kind, stay anonymous, and never share personal details.</p>'],
 '/privacy':['Privacy Policy — Scout Connect','What Scout Connect stores and never collects. 1:1 chat history stays on your own device.','<h1>Privacy Policy</h1><p>No real name, birthdate or contact details. 1:1 history is saved on your own device.</p>'],
 '/terms':['Terms & Conditions — Scout Connect','Scout Connect terms for anonymous 1:1 Scout chat and five-member Campfire Circle group chat.','<h1>Terms &amp; Conditions</h1><p>Anonymous community chat for Scouts and Rover Scouts who accept the rules.</p>'],
 '/support':['Support — Scout Connect','Scout Connect support: safety help, reports and appeals, and common matching problems.','<h1>Support</h1><p>Help with safety, reports, appeals and matching problems.</p>'],
 '/contact':['Contact — Scout Connect','Contact Scout Connect customer support and the official team by email.','<h1>Contact</h1><p>Customer Support and Official Team email contacts.</p>'],
 '/status':['Status — Scout Connect','Scout Connect service status for Meet a Scout and Campfire Circle.','<h1>Status</h1><p>Meet a Scout and Campfire Circle status.</p>'],
 '/scout-strangers':['Meet a Scout — Anonymous 1:1 Scout Chat','Random anonymous 1:1 chat for Rover Scouts aged 18–25. No account, skip, report or block anytime.','<h1>Meet a Scout</h1><p>Random anonymous one-to-one chat for Rover Scouts aged 18–25.</p>'],
 '/scout-circle':['Campfire Circle — Scout Group Chat of Five','Join a private Campfire Circle group of exactly five Scouts, with AI moderation and report hold.','<h1>Campfire Circle</h1><p>A private group chat of exactly five Scouts, moderated for safety.</p>'],
}
const noindex=['/admin','/system-admin/login','/super-admin/login','/admin/login','/moderator/login','/staff-invite','/moderator','/restricted','/rover','/scout']
const tpl=readFileSync('dist/index.html','utf8')
const esc=s=>s.replace(/&/g,'&amp;').replace(/"/g,'&quot;')
function render(path,title,desc,body,robots){
 let h=tpl
 h=h.replace(/<title>.*?<\/title>/,`<title>${esc(title)}</title>`)
 h=h.replace(/<meta name="description" content="[^"]*" \/>/,`<meta name="description" content="${esc(desc)}" />`)
 h=h.replace(/<link rel="canonical" href="[^"]*" \/>/,`<link rel="canonical" href="${base}${path==='/'?'/':path}" />`)
 h=h.replace(/<meta property="og:title" content="[^"]*" \/>/,`<meta property="og:title" content="${esc(title)}" />`)
 h=h.replace(/<meta property="og:description" content="[^"]*" \/>/,`<meta property="og:description" content="${esc(desc)}" />`)
 h=h.replace(/<meta property="og:url" content="[^"]*" \/>/,`<meta property="og:url" content="${base}${path==='/'?'/':path}" />`)
 h=h.replace(/<meta name="twitter:title" content="[^"]*" \/>/,`<meta name="twitter:title" content="${esc(title)}" />`)
 h=h.replace(/<meta name="twitter:description" content="[^"]*" \/>/,`<meta name="twitter:description" content="${esc(desc)}" />`)
 h=h.replace(/<meta name="robots" content="[^"]*" \/>/,`<meta name="robots" content="${robots}" />`)
 h=h.replace('<div id="root"></div>',`<div id="root"><main>${body}</main></div>`)
 return h
}
for(const [path,[t,d,b]] of Object.entries(pages)){
 const html=render(path,t,d,b,'index, follow')
 if(path==='/') writeFileSync('dist/index.html',html)
 else { mkdirSync('dist'+path,{recursive:true}); writeFileSync('dist'+path+'/index.html',html) }
}
for(const path of noindex){
 mkdirSync('dist'+path,{recursive:true})
 writeFileSync('dist'+path+'/index.html',render(path,'Scout Connect','Scout Connect.','<h1>Scout Connect</h1>','noindex, nofollow'))
}
writeFileSync('dist/404.html',render('/404','Page not found — Scout Connect','That page does not exist on Scout Connect.','<h1>Page not found</h1><p>That page does not exist. <a href="/">Back home</a></p>','noindex, nofollow'))
console.log('prerendered',Object.keys(pages).length,'public +',noindex.length,'noindex + 404')
