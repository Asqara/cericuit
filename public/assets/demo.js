const card = document.getElementById('card');
const q = document.getElementById('q');
const music = document.getElementById('music');
const sound = document.getElementById('sound');
const slow = document.getElementById('slow');
const react = document.getElementById('react');
const turn = document.getElementById('turn');
const next = document.getElementById('next');
const votes = document.getElementById('votes');
const go = document.getElementById('go');
const closeRoom = document.getElementById('closeRoom');
const panel = document.getElementById('panel');
const info = document.getElementById('info');
const confirmBtn = document.getElementById('confirmBtn');
const names=['Naya','Bima','Ayu','Dito'],questions=['Apa jajanan favoritmu waktu kecil?','Lagu apa yang bikin kamu semangat?','Mau liburan ke mana bareng kita?','Kalau bisa ngobrol sama hewan, kamu pilih apa?','Siapa yang paling sering bikin kamu ketawa?','Hal kecil apa yang bikin kamu bahagia hari ini?']
let idx=0,bag=[],last,openCard=false,ctx,loop,beat=0,fx=true,ended=false;
const reduced=matchMedia('(prefers-reduced-motion: reduce)').matches
function tone(f,d=.15,v=.06,t=0){if(!window.AudioContext)return;ctx??=new AudioContext();ctx.resume();let a=ctx.createOscillator(),g=ctx.createGain(),s=ctx.currentTime+t;a.frequency.value=f;a.connect(g).connect(ctx.destination);g.gain.setValueAtTime(.0001,s);g.gain.exponentialRampToValueAtTime(v,s+.012);g.gain.exponentialRampToValueAtTime(.0001,s+d);a.start(s);a.stop(s+d+.01)}
let bus
function swing(d){
 if(!fx||!window.AudioContext||reduced)return
 ctx??=new AudioContext();ctx.resume()
 bus=ctx.createGain();bus.connect(ctx.destination)
 const start=ctx.currentTime,buf=ctx.createBuffer(1,Math.ceil(ctx.sampleRate*d),ctx.sampleRate)
 const data=buf.getChannelData(0)
 for(let i=0;i<data.length;i++)data[i]=Math.random()*2-1
 for(let [k,offset] of [.085,.31,.54].entries()){
  const t=start+d*offset,len=.34*d,src=ctx.createBufferSource(),filter=ctx.createBiquadFilter(),pan=ctx.createStereoPanner(),g=ctx.createGain()
  src.buffer=buf;filter.type='bandpass';filter.Q.value=1.8
  filter.frequency.setValueAtTime(290,t);filter.frequency.exponentialRampToValueAtTime(2100+k*400,t+len*.47);filter.frequency.exponentialRampToValueAtTime(390,t+len)
  const dir=k%2?1:-1;pan.pan.setValueAtTime(dir*.8,t);pan.pan.linearRampToValueAtTime(-dir*.8,t+len)
  g.gain.setValueAtTime(0,t);g.gain.linearRampToValueAtTime(.32,t+len*.44);g.gain.exponentialRampToValueAtTime(.0001,t+len)
  src.connect(filter).connect(pan).connect(g).connect(bus);src.start(t);src.stop(t+len)
 }
 ;[.09,.145,.2,.25,.30,.35,.4,.45,.51,.58,.66,.75,.85].forEach((u,i)=>{
  let o=ctx.createOscillator(),v=ctx.createGain(),t=start+d*u
  o.type='triangle';o.frequency.setValueAtTime(550+i*64,t);o.frequency.exponentialRampToValueAtTime(260+i*25,t+.04)
  v.gain.setValueAtTime(.0001,t);v.gain.linearRampToValueAtTime(.085,t+.003);v.gain.exponentialRampToValueAtTime(.0001,t+.06)
  o.connect(v).connect(bus);o.start(t);o.stop(t+.065)
 })
}
function toggle(el){let b=el.ariaPressed!='true';el.ariaPressed=b;return b}
music.onclick=()=>{if(toggle(music)){let play=()=>{let n=beat++%16;tone([523,659,784,659,587,659,493,392,440,523,659,784,880,784,659,587][n],.57,.024);if(n%4===0)tone([261,196,220,174][n/4],1.2,.025)};play();loop=setInterval(play,390)}else clearInterval(loop)}
sound.onclick=()=>{fx=toggle(sound);if(!fx&&bus)bus.gain.value=0;sound.textContent=fx?'🔊':'🔇';if(fx)tone(780)}
slow.onclick=()=>toggle(slow)
function pop(icon,x,y,dx){let el=document.createElement('span');el.className='pop';el.textContent=icon;el.style.left=x-18+'px';el.style.top=y-30+'px';document.body.append(el);el.animate([{opacity:1},{transform:reduced?'none':'translate('+dx+'px,-155px) rotate(15deg)',opacity:0}],{duration:950,easing:'ease-out'}).finished.then(()=>el.remove())}
for(let e of ['💗','😂','🥹','👏','😮']){let b=document.createElement('button');b.textContent=e;b.onclick=()=>{let r=b.getBoundingClientRect();pop(e,r.x+24,r.y,Math.random()*60-30);if(fx)tone(830,.12)};react.append(b)}
function label(){turn.textContent='Giliran '+names[idx]+'!';next.textContent='Berikutnya • '+names[(idx+1)%4]}
let phase='draw',approved=new Set()
const required=Math.ceil(names.length/2)
function lockCard(lock){
 card.tabIndex=lock?-1:0;card.setAttribute('aria-disabled',String(lock))
 card.setAttribute('aria-label',lock?(openCard?last:'Kartu tertutup'):'Ketuk untuk menarik kartu')
}
card.onclick=()=>{if(!ended&&!openCard&&!go.disabled)go.click()}
card.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();if(!e.repeat)card.click()}}
function clearVotes(){approved.clear();votes.replaceChildren();votes.hidden=true}
function ask(){
 phase='vote';go.disabled=true;go.textContent='Menunggu persetujuan · 0/'+required
 next.textContent='Butuh '+required+' persetujuan dari '+names.length+' pemain'
 votes.hidden=false;votes.innerHTML='<div>Simulasi • Ketuk nama yang setuju</div>'
 names.forEach((name,i)=>{
  if(i===idx)return
  const b=document.createElement('button');b.textContent=name;votes.append(b)
  b.onclick=()=>{
   if(phase!=='vote'||approved.has(i))return
   approved.add(i);b.disabled=true;b.textContent='✓ '+name
   if(fx)tone(520+approved.size*125)
   if(approved.size>=required){
    phase='ready';go.disabled=false;go.textContent='Lanjut ke '+names[(idx+1)%names.length]+' →'
    next.textContent=approved.size+' dari '+names.length+' pemain setuju ✓'
    votes.hidden=true
   }else go.textContent='Menunggu persetujuan · '+approved.size+'/'+required
  }
 })
}
go.onclick=async()=>{
if(go.disabled)return
if(phase==='story'){ask();return}
if(phase==='vote'||(openCard&&approved.size<required))return
if(ended){phase='draw';lockCard(false);ended=false;idx=0;bag=[];last=null;label();go.textContent='✦　Tarik kartu　✦';closeRoom.disabled=false;return}
lockCard(true);go.disabled=closeRoom.disabled=true
if(openCard){await card.animate([{opacity:1},{opacity:0,transform:reduced?'rotateY(180deg)':'translateY(25px) rotateY(180deg) scale(.84)'}],180).finished;clearVotes();phase='draw';lockCard(false);card.className='';idx=(idx+1)%4;label();go.textContent='✦　Tarik kartu　✦';openCard=false}
else{
if(!bag.length){bag=questions.slice();for(let i=bag.length-1;i;i--){let j=Math.floor(Math.random()*(i+1));[bag[i],bag[j]]=[bag[j],bag[i]]}if(bag.at(-1)==last)bag.reverse()}
last=bag.pop();q.textContent='♡';setTimeout(()=>q.textContent=last,reduced?0:slow.ariaPressed=='true'?2100:700);go.textContent='Mengambil kartu…';if(fx)tone(392,.19);swing(slow.ariaPressed=='true'?3.3:1.1)
let frames=[[0,0,0,0,0,1],[.12,-4,6,-6,0,.96],[.33,-31,-17,-15,135,1.04],[.51,0,-26,9,310,1.09],[.70,13,-9,5,445,1.07],[.84,0,3,-2,540,.97],[.93,0,-2,1,540,1.02],[1,0,0,0,540,1]].map(([offset,x,y,z,a,s])=>({offset,transform:'translate('+x+'px,'+y+'%) rotateZ('+z+'deg) rotateY('+a+'deg) scale('+s+')',easing:'ease-in-out'}))
await card.animate(reduced?[{opacity:1},{opacity:0}]:frames,reduced?120:slow.ariaPressed=='true'?3300:1100).finished
card.className='open';openCard=true;phase='story';lockCard(true);go.textContent='Aku sudah cerita';next.textContent='Ceritakan jawabanmu ke teman-teman';if(fx){tone(659);tone(988,.3,.045,.09)}
let r=card.getBoundingClientRect();if(!reduced)for(let i of [-1,1])pop('✨',innerWidth/2+i*r.width*.48,r.y+85,i*33)}
go.disabled=closeRoom.disabled=false}
function modal(end){document.getElementById('title').textContent=end?'Tutup ruang?':'Urutan pemain';info.textContent=end?'Sesi demo akan berakhir. Kamu bisa memulai lagi dari awal.':names.map((n,i)=>n+(i==idx?' (giliran ini)':'')).join(' → ');confirmBtn.hidden=!end;panel.showModal()}
people.onclick=()=>modal(false);closeRoom.onclick=()=>modal(true);confirmBtn.onclick=()=>{panel.close();if(music.ariaPressed=='true')music.click();clearVotes();phase='end';go.disabled=false;ended=true;openCard=false;lockCard(true);card.className='';turn.textContent='Sampai ketemu lagi!';next.textContent='Sesi demo selesai';go.textContent='Main lagi';closeRoom.disabled=true}

document.getElementById('dismiss').onclick=()=>panel.close();
document.addEventListener('visibilitychange',()=>{if(document.hidden)ctx?.suspend();else if(ctx)ctx.resume()});
