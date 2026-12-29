import { Check, Search, CircleCheck, TriangleAlert } from "lucide-react";
import { coverageFor } from "../../knowledge/index-coverage";

export function IndexCoverage({ total, indexed }: { total?: number; indexed?: number }) {
  const coverage = coverageFor(total, indexed);
  const { complete, label, note, percent } = coverage;
  const Icon = complete ? CircleCheck : TriangleAlert;
  return <section className="km-coverage" aria-label="Document coverage">
    <div>
      <h3>Document coverage</h3>
      <div className="km-figure">
        <strong>{label}{percent !== undefined && <span>%</span>}</strong>
        {note && <span className={complete ? "km-good" : "km-warn"}><Icon size={15}/>{note}</span>}
      </div>
      <p>{percent === undefined ? total === 0 && indexed === 0 ? "No documents yet" : "Coverage unavailable"
        : indexed?.toLocaleString() + " of " + total?.toLocaleString() + " documents indexed"}</p>
      {percent !== undefined && <div aria-hidden="true" className="km-track"><div style={{width: percent + "%"}} /></div>}
    </div>
    <Stack done={complete}/>
  </section>;
}

function Stack({done}: {done: boolean}) {
  return <svg className="km-stack" viewBox="0 0 336 212" aria-hidden="true">
<defs><linearGradient id="km-top" x2=".9" y2="1"><stop stopColor="#fff"/><stop offset=".37" stopColor="#ebf5ff"/><stop offset="1" stopColor="#adceff"/></linearGradient>
<linearGradient id="km-side"><stop stopColor="#387efa"/><stop offset=".47" stopColor="#82c8ff"/><stop offset=".55" stopColor="#4485ff"/><stop offset="1" stopColor="#073cca"/></linearGradient>
<linearGradient id="km-glass" x2="1" y2=".3"><stop stopColor="#bcecff"/><stop offset="1" stopColor="#366eff"/></linearGradient>
<filter id="km-blur" x="-50%" y="-60%" width="200%" height="225%"><feGaussianBlur stdDeviation="10"/></filter>
<pattern id="km-plane" width="62" height="31" patternUnits="userSpaceOnUse"><path d="M0 15.5L31 0l31 15.5L31 31Z" stroke="#76a3f2" fill="none" opacity=".4" strokeWidth=".65"/></pattern></defs>
<path fill="url(#km-plane)" d="M0 0h336v212H0z" opacity=".72"/>
<path d="M58 139L169 86l108 53-110 58Z" fill="#2767fe" opacity=".38" filter="url(#km-blur)"/>
{[2,1,0].map(i=><g key={i} transform={'translate(166 '+(77+30*i)+')'}>
<path d="M-93 -2v10Q-93 13 -85 17L-11 54Q0 59 11 54L85 17Q93 13 93 8V-2" fill="url(#km-side)" stroke="#2863e0" strokeWidth="1.5"/>
<path d="M-86 -8L-11 -46Q0 -51 11 -46L86 -8Q101 0 86 8L11 46Q0 51 -11 46L-86 8Q-101 0 -86 -8Z" fill={i?'url(#km-glass)':'url(#km-top)'} stroke={i?'#a1e3ff':'#719fff'} strokeWidth="1.6"/>
<path d="M-89 5L-10 45Q0 50 10 45L89 5" stroke="white" strokeWidth="2" opacity=".9" fill="none"/>
{[0,1,2].map(x=><circle key={x} cx={-76+x*7} cy={16+x*3.5} r="1.7" fill="white"/>)}</g>)}
<g transform="matrix(.97 .5 -.97 .5 166 75)"><rect x="-33" y="-35" width="64" height="70" rx="7" fill="#477ef2" opacity=".26"/>
<rect x="-37" y="-39" width="64" height="70" rx="6" fill="white" stroke="#83b6ff" strokeWidth="2.2"/><path d="M-23 -21H-2M-23 -7H13M-23 6H13M-23 18H5" fill="none" stroke="#4688ff" strokeWidth="5" strokeLinecap="round"/></g>
<circle cx="238" cy="132" r="26" fill="#2551cc" opacity=".3" filter="url(#km-blur)"/><circle cx="238" cy="124" r="24" fill={done?'#007f65':'#205ce5'} stroke="white" strokeWidth="3.5"/>
{done?<Check x="225" y="111" width="26" height="26" stroke="white"/>:<Search x="225" y="111" width="26" height="26" stroke="white" strokeWidth="2.5"/>}
</svg>;
}
