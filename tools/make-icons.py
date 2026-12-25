from PIL import Image, ImageDraw, ImageFilter
import math, os

def lerp(a,b,t): return tuple(int(a[i]+(b[i]-a[i])*t) for i in range(3))
def bez(p0,p1,p2,p3,n=120):
    pts=[]
    for i in range(n+1):
        t=i/n; u=1-t
        x=u*u*u*p0[0]+3*u*u*t*p1[0]+3*u*t*t*p2[0]+t*t*t*p3[0]
        y=u*u*u*p0[1]+3*u*u*t*p1[1]+3*u*t*t*p2[1]+t*t*t*p3[1]
        pts.append((x,y))
    return pts

def make(size):
    S=size*8
    img=Image.new('RGBA',(S,S),(0,0,0,0))
    d=ImageDraw.Draw(img)
    # background rounded square with vertical gradient
    bg=Image.new('RGBA',(S,S),(0,0,0,0)); bd=ImageDraw.Draw(bg)
    for y in range(S):
        t=y/S
        col=lerp((18,26,58),(6,9,20),t)
        bd.line([(0,y),(S,y)],fill=col+(255,))
    mask=Image.new('L',(S,S),0); ImageDraw.Draw(mask).rounded_rectangle([0,0,S-1,S-1],radius=int(S*0.23),fill=255)
    img.paste(bg,(0,0),mask)
    # outer ring
    cx=cy=S/2; R=S*0.30
    for i in range(360):
        a0=math.radians(i); a1=math.radians(i+1)
        t=i/360
        col=lerp((76,224,255),(139,123,255),t)
        d.line([(cx+math.cos(a0)*R,cy+math.sin(a0)*R),(cx+math.cos(a1)*R,cy+math.sin(a1)*R)],fill=col+(255,),width=int(S*0.032))
    w=int(S*0.045)
    # two sine strands
    for flip in (0,1):
        p0=(S*0.20, S*(0.30 if flip==0 else 0.70)); p3=(S*0.80, S*(0.70 if flip==0 else 0.30))
        p1=(S*0.42, S*(0.30 if flip==0 else 0.70)); p2=(S*0.58, S*(0.70 if flip==0 else 0.30))
        pts=bez(p0,p1,p2,p3)
        for i in range(len(pts)-1):
            t=i/(len(pts)-1); col=lerp((76,224,255),(255,122,200),t)
            d.line([pts[i],pts[i+1]],fill=col+(255,),width=w)
    # nodes
    for (nx,ny,col) in [(0.20,0.30,(76,224,255)),(0.80,0.30,(139,123,255)),(0.20,0.70,(139,123,255)),(0.80,0.70,(255,122,200)),(0.50,0.50,(255,255,255))]:
        r=S*(0.058 if (nx,ny)!=(0.5,0.5) else 0.05)
        x=nx*S; y=ny*S
        d.ellipse([x-r,y-r,x+r,y+r],fill=col+(255,))
    # clip to rounded square
    out=Image.new('RGBA',(S,S),(0,0,0,0)); out.paste(img,(0,0),mask)
    return out.resize((size,size),Image.LANCZOS)

os.makedirs(r'E:\浏览器harness\Chord\extension\icons',exist_ok=True)
for s in (16,32,48,128):
    make(s).save(rf'E:\浏览器harness\Chord\extension\icons\icon{s}.png')
print('ok')
