import { useId } from "react";
import { Check, Minus } from "lucide-react";

export function SetupProgress({ step, skip = false }: { step: 0 | 1 | 2 | 3; skip?: boolean }) {
  return <ol className="setup-progress" aria-label="Server setup">
    {["Connect", "Instance", "Project"].map((name, index) =>
      <li key={name} aria-current={step === index ? "step" : undefined} className={step > index ? "complete" : ""}>
        <span>{step <= index ? index + 1 : skip && index === 1 ? <Minus size={16} aria-label="Skipped" /> : <Check size={16} aria-label="Complete" />}</span>
        {name}
      </li>)}
  </ol>;
}

export function ServerGraphic({ windows = true }: { windows?: boolean }) {
  const id = useId();
  const paint = (name: string) => "url(#" + id + name + ")";
  return <svg viewBox="0 0 240 172" className="setup-graphic" aria-hidden="true">
    <defs>
      <linearGradient id={id + "face"} x2=".86" y2=".32"><stop stopColor="#8cbfff"/><stop offset=".59" stopColor="#407fff"/><stop offset="1" stopColor="#2152df"/></linearGradient>
      <linearGradient id={id + "edge"}><stop stopColor="#1c50da"/><stop offset=".92" stopColor="#5e9bff"/><stop offset="1" stopColor="#4874ea"/></linearGradient>
      <linearGradient id={id + "lid"} x2="1" y2=".5"><stop stopColor="#feffff"/><stop offset=".68" stopColor="#f6faff"/><stop offset="1" stopColor="#c1d8ff"/></linearGradient>
      <radialGradient id={id + "shadow"}><stop stopColor="#2058ea" stopOpacity=".3"/><stop offset="1" stopColor="#2058ea" stopOpacity="0"/></radialGradient>
      <pattern id={id + "grid"} width="42" height="21" patternUnits="userSpaceOnUse"><path d="m0 0 42 21M0 21 42 0" stroke="#a8c7ff" strokeWidth=".75" opacity=".48" fill="none"/></pattern>
    </defs>
    <rect width="240" height="172" fill={paint("grid")} />
    <ellipse cx="123" cy="121" rx="95" ry="45" fill={paint("shadow")}/>
    <g fill="white" stroke="#9ebfff"><path d="M101 123 72 137H39L20 147M172 101l27 13h24M79 76 43 57H15M172 72l36-18h15" fill="none"/><circle cx="20" cy="147" r="3"/><circle cx="223" cy="114" r="3"/><circle cx="15" cy="57" r="3"/><circle cx="223" cy="54" r="3"/></g>
    {[42,21,0].map(y => <g key={y} transform={"translate(0 " + y + ")"}>
      <path d="M55 57 119 61 185 57V73Q185 78 180 81L127 107Q120 111 113 107L60 81Q55 78 55 73Z" fill={paint("face")}/>
      <path d="M120 80V108Q124 108 128 106L181 80Q185 78 185 73V57Z" fill={paint("edge")}/>
      <path d="M60 51 112 25Q120 21 128 25L180 51Q191 57 180 63L128 89Q120 93 112 89L60 63Q49 57 60 51Z" fill={paint("lid")} stroke="#6b9aff"/>
      <path d="m56 59q1 3 5 5l51 26q8 4 16 0l51-26q4-2 5-5" fill="none" stroke="white" strokeWidth="1.4"/>
      <g transform="translate(64 71) skewY(26)"><rect x="-3" y="-1" width="44" height="7" rx="3" fill="#1746b4"/><circle cx="1" cy="2.5" r="1.6" fill="#8bf0ff"/><circle cx="6" cy="2.5" r="1.6" fill="white"/><path d="M13 2.5H36" stroke="#7ca7ff"/></g>
      <path transform="translate(148 91) skewY(-26)" d="M0 0h32v6H0z" fill="#1f49af" stroke="#5080df" strokeWidth="6" strokeDasharray="1.6 2"/>
    </g>)}
    {windows ? <path transform="matrix(.74 -.36 .76 .38 91 56)" d="M0 0H18V18H0ZM21 0H39V18H21ZM0 21H18V39H0ZM21 21H39V39H21Z" fill={paint("face")}/> :
      <path transform="matrix(.74 -.36 .76 .38 91 56)" d="m3 6 13 13L3 32M19 32h17" stroke={paint("face")} strokeWidth="5" fill="none"/>}
  </svg>;
}
