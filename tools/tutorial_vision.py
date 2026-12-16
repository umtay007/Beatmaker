"""Local DAW frame analysis. No tutorial audio or frames go into projects."""
import base64, json, re, subprocess, tempfile
from pathlib import Path
import cv2
import numpy as np
from rapidocr_onnxruntime import RapidOCR

def roll(image, words):
    """Recover a visible FL grid using a labelled keyboard key and repeating bar lines."""
    h,w=image.shape[:2]
    keys=[]
    for x,y,text in words:
        match=re.fullmatch(r'([A-G])(#?)(\d)',text.upper().strip())
        if x<w*.38 and match:
            pitch=12*int(match[3])+[9,11,0,2,4,5,7][ord(match[1])-65]+bool(match[2])
            keys.append((x,y,pitch))
    if not keys:return []
    # Channel racks also contain pitch labels and aligned rectangles. Require
    # a band of bright piano keys near the OCR anchor before measuring rows.
    light=(image[:,:int(w*.45)].min(axis=2)>148).mean(axis=0)>.24
    span=max(7,round(.006*w))
    nearby=np.convolve(light.astype(int),np.ones(span,dtype=int),'same')==span
    radius=round(.045*w)
    keys=[k for k in keys if nearby[max(0,k[0]-radius):k[0]+radius].any()]
    if not keys:return []
    x0,y0,key=keys[0]
    b,g,r=cv2.split(image)
    mask=((g>154)&(r>65)&(b>70)&(g.astype(float)>r*.83)).astype('uint8')
    stats=cv2.connectedComponentsWithStats(mask)[2]
    boxes=[(int(x),int(y),int(a),int(d)) for x,y,a,d,n in stats if x>x0+12 and y<h*.84 and
           5<=d<h*.064 and 5<=a<w*.55 and n>.54*a*d]
    if len(boxes)<3:return []
    heights=[q[3] for q in boxes]
    ht=max(heights,key=heights.count)
    boxes=[q for q in boxes if abs(q[3]-ht)<=1]
    if len(boxes)<3:return []
    delta=[(y-y0)/(key-p) for _,y,p in keys if p!=key and abs((y-y0)/(key-p)-ht)<5]
    row=float(np.median(delta)) if delta else ht+max(1,round(ht*.075))
    # A keyboard label can be partly obscured. Fit the nearest row lattice to the boxes.
    residuals=[(y+d/2-y0)/row for x,y,a,d in boxes]
    y0+=np.median([v-round(v) for v in residuals])*row
    gray=cv2.cvtColor(image,cv2.COLOR_BGR2GRAY)
    x1=min(x for x,_,_,_ in boxes)
    profile=np.median(gray[round(h*.24):round(h*.66):4,:],axis=0)
    line=np.where(profile[x1:]<np.median(profile[x1:])*.59)[0]+x1
    groups=np.split(line,np.where(np.diff(line)>3)[0]+1)
    strong=[int(np.mean(q)) for q in groups if 0<len(q)<8]
    gaps=np.diff(strong)
    gaps=gaps[(gaps>54)&(gaps<w*.64)]
    if not len(gaps):return []
    bar=float(max(gaps,key=lambda g:sum(abs(gaps-g)<=3)))
    like=gaps[abs(gaps-bar)<=3]
    if len(like)<2:return []
    bar=float(np.mean(like))
    origin=min((x for x in strong if any(abs(t-x-bar)<4 for t in strong)),default=x1)
    origin+=round((x1-origin)/bar)*bar
    if origin>x1+4:origin-=bar
    result=[]
    for x,y,width,height in sorted(boxes):
        p=key-round((y+height/2-y0)/row)
        start=round((x-origin)*16/bar)
        dur=max(1,round(width*16/bar))
        if 0<=start<128 and 12<=p<=108 and abs((x-origin)*16/bar-start)<.32:
            result.append(dict(pitch=p,start=start*24,dur=dur*24))
    return result if len(result)>=3 else []

def dial(gray,x,y,height):
    """Serum dark circular knobs with a white radial tick and a 270 degree sweep."""
    radius=max(8,round(height*.94))
    left=max(0,x-2*radius)
    top=max(0,y-4*radius)
    area=gray[top:y,left:x+2*radius]
    if area.size<100:return
    circles=cv2.HoughCircles(area,cv2.HOUGH_GRADIENT,dp=1,minDist=radius,
        param1=70,param2=16,minRadius=round(radius*.67),maxRadius=round(radius*1.25))
    if circles is None:return
    for cx,cy,r in circles[0]:
        if abs(cx+left-x)>.37*r or not 1.25*r<y-top-cy<2.35*r:continue
        angles=np.deg2rad(np.arange(135,406))
        radii=np.linspace(.37,.79,9)[:,None]*r
        px=np.rint(cx+radii*np.cos(angles)).astype(int)
        py=np.rint(cy+radii*np.sin(angles)).astype(int)
        if px.min()<0 or py.min()<0 or px.max()>=area.shape[1] or py.max()>=area.shape[0]:continue
        strength=area[py,px].astype(float).mean(axis=0)
        peak=int(strength.argmax())
        other=strength[np.abs(np.arange(len(angles))-peak)>24]
        if strength[peak]-np.median(strength)>35 and strength[peak]-other.max()>20:
            return round(100*peak/270)

def inspect_frame(image,sec,ocr):
    lines=ocr(image,use_cls=False)[0] or []
    words=[(int((b[0][0]+b[2][0])/2),int((b[0][1]+b[2][1])/2),t.strip()) for b,t,c in lines if c>=.65]
    text=' '.join(t for _,_,t in words)
    plugin=next((p for p in ['Serum','Pigments','Omnisphere','Nexus','Kontakt','Hive','Spire','Analog Lab','Zenology','Synplant'] if p.lower() in text.lower()),'')
    bpm=re.search(r'\b(0?[6-9]\d|1\d\d|20\d)\.000\b',text)
    notes=roll(image,words)
    preset=''
    for x,y,t in words:
        if plugin and y<image.shape[0]*.56 and re.match(r'^(?:LD|PL|KY|PD|BS|SYN|ARP|KEYS|LEAD|PAD|BELL|BASS|PLUCK)[ _.\-]*[A-Za-z0-9]',t,re.I) and len(t)>6 and not t.lower().startswith(('playlist','keyboard','pluck volume')):
            if x>image.shape[1]*.27 and ('[' in t or '-' in t or ' ' in t or '_' in t):
                preset=t.strip('* -')[:85]
                break
    controls={}
    estimates={}
    if plugin=='Serum' and not notes and 'UNISON' in text.upper():
        gray=cv2.cvtColor(image,cv2.COLOR_BGR2GRAY)
        for box,label,confidence in lines:
            name=label.strip().lower()
            if name not in ('cutoff','drive','detune','attack','decay','sustain','release','res') or confidence<.78:continue
            if sum(t.lower()==name for _,_,t in words)!=1:continue
            xy=np.mean(box,axis=0).astype(int)
            value=dial(gray,*xy,box[2][1]-box[0][1])
            if value is not None:estimates['resonance' if name=='res' else name]=value
    for x,y,t in words:
        # Only accept a visible numeric percentage next to its label. Do not
        # treat a knob pointer angle or a frequency in Hz as normalized gain.
        match=re.search(r'(cutoff|resonance|drive|attack|release|decay|sustain|detune|mix|reverb|feedback|width|delay)\s*[:=]?\s*(100|\d{1,2})\s*%',t,re.I)
        if match:controls[match[1].lower()]=int(match[2])
        if re.fullmatch(r'(cutoff|resonance|drive|attack|release|decay|sustain|detune|mix|reverb|feedback|width|delay)',t,re.I):
            values=[u for a,b,u in words if abs(b-y)<18 and x<a<x+180 and re.fullmatch(r'(100|\d{1,2})%',u)]
            if len(values)==1:controls[t.lower()]=int(values[0][:-1])
    return dict(second=round(sec,2),plugin=plugin,preset=preset,controls=controls,estimates=estimates,notes=notes,bpm=int(bpm[1]) if bpm else None)

def scenes(files, count=24):
    """Keep cuts across the entire timeline, with coverage even for static DAW shots."""
    scores = []
    previous = None
    for file in files:
        image = cv2.imread(str(file), cv2.IMREAD_REDUCED_GRAYSCALE_8)
        current = cv2.resize(image,(96,54))
        scores.append(float(cv2.absdiff(current,previous).mean()) if previous is not None else 0)
        previous = current
    groups = np.array_split(np.arange(len(files)), min(count,len(files))) if files else []
    return [int(group[np.argmax([scores[i] for i in group])]) for group in groups]


def captions(yt, info):
    for field in ['subtitles','automatic_captions']:
        tracks=info.get(field) or {}
        for track in tracks.get('en',[])+tracks.get('en-orig',[]):
            if track.get('ext')!='json3':continue
            try:
                with yt.urlopen(track['url']) as response:
                    events=json.loads(response.read(4000000))['events']
                return [(e.get('tStartMs',0)/1000,' '.join(seg['utf8'] for seg in e['segs'] if 'utf8' in seg))
                        for e in events if 'segs' in e]
            except Exception:
                continue
    return []


def frames(data, speech):
    if 'frames' in data:
        for obj in data['frames'][:24]:
            jpg=base64.b64decode(obj['jpeg'],validate=True)
            if len(jpg)>3000000:raise ValueError('Frame too large')
            im=cv2.imdecode(np.frombuffer(jpg,np.uint8),cv2.IMREAD_COLOR)
            if im is not None:yield float(obj['time']),im
        return
    import yt_dlp
    video=data['video']
    if not re.fullmatch(r'[\w-]{11}',video,re.ASCII):raise ValueError('Expected a YouTube video ID')
    start=min(36000,max(0,float(data.get('start',0))))
    step=min(10,max(.5,float(data.get('step',3))))
    with yt_dlp.YoutubeDL(dict(quiet=True,no_warnings=True,socket_timeout=8,retries=0,
          format='bestvideo[height<=1080][ext=mp4][protocol=https]/best[height<=1080][protocol=https]')) as yt:
        info=yt.extract_info('https://www.youtube.com/watch?v='+video,download=False)
        url=info['url']
        deep=bool(data.get('deep'))
        if deep:
            duration=float(info.get('duration') or 0)
            if not 0<duration<=1800:raise ValueError('Scene scan supports videos up to 30 minutes. Use a section scan.')
            start=0
            step=max(.25,duration/96)
            speech.extend(captions(yt,info))
    with tempfile.TemporaryDirectory() as folder:
        cmd=['ffmpeg','-nostdin','-loglevel','error','-threads','3','-ss',str(start),'-i',url,'-an','-vf',f'fps=1/{step}',
             '-frames:v','96' if deep else '12','-q:v','3','-start_number','0',str(Path(folder)/'%03d.jpg')]
        proc=subprocess.run(cmd,timeout=290 if deep else 140,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        if proc.returncode:raise ValueError('Could not read public frames. Try a local tutorial file.')
        files=sorted(Path(folder).glob('*.jpg'))
        for i in scenes(files) if deep else range(len(files)):
            file=files[i]
            yield start+(i+.5)*step,cv2.imread(str(file))

def analyze(data):
    reader=RapidOCR(intra_op_num_threads=3,inter_op_num_threads=1)
    results=[]
    speech=[]
    for sec,image in frames(data,speech):
        if image.shape[1]>1920:image=cv2.resize(image,(1920,round(image.shape[0]*1920/image.shape[1])))
        frame=inspect_frame(image,sec,reader)
        # Keep only supported production cues, never free-form transcript instructions.
        text=' '.join(t for time,t in speech if sec-6<=time<=sec+2)
        spoken={}
        for name,value in re.findall(r'\b(cutoff|resonance|drive|attack|release|decay|sustain|detune|width)\s*(?:at|to|is)?\s*(100|\d{1,2})\s*(?:%|percent)',text,re.I):
            spoken[name.lower()]=int(value)
        if spoken:frame['spoken']=spoken
        results.append(frame)
    if not results:raise ValueError('No frames. Check the starting time.')
    return results

