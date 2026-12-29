"""Run only in the isolated project. Inputs include the URL for every series."""
import csv
from base64 import b64decode
import json
import math
import textwrap
from pathlib import Path
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np

# Downloads carry their own source data. The project also keeps editable JSON.
embedded = ""
data = json.loads(b64decode(embedded) if embedded else Path("series.json").read_text())
series, labels = data["series"], data["labels"]
colors = ["#64e4cb", "#ffb670", "#b1adff", "#84c0ff"]
ink, muted, ground = "#f1f5fa", "#adbacc", "#102129"
plt.rcParams.update({"font.family":"DejaVu Sans", "font.size":14, "text.color":ink, "axes.labelcolor":ink,
                     "xtick.color":muted,"ytick.color":muted, "axes.facecolor":ground, "figure.facecolor":ground})
fig = plt.figure(figsize=(8.2, 6.05), dpi=150)
title=textwrap.shorten(data["title"],64,placeholder="…")
fig.text(.067,.91,title,fontweight="bold",size=20 if len(title)<34 else 17 if len(title)<50 else 14)
fig.text(.068,.847,data["unit"][:62],color=muted,size=13)
ax=fig.add_axes([.10,.155,.85,.48])
totals=[]
n=len(series)
x=np.arange(len(labels))
for i,item in enumerate(series):
    values=item["values"]
    if len(values)!=len(labels) or not all(isinstance(y,(float,int)) and math.isfinite(y) for y in values):
        raise ValueError("series shape")
    color=colors[i]
    total=round(sum(values), 5)
    totals.append(total)
    name=item["name"]
    caption=(name+"    "+f"{total:,.2f}") if data.get("additive") else name
    fig.text(.069+i*(.88/n),.728,caption[:max(12,46//n)],size=16 if n<3 else 12,weight="bold",color=color)
    if data.get("style")=="line":
        ax.plot(x,values,color=color,linewidth=3,marker='o',markersize=6,zorder=3)
    else:
        width=.79/n
        bars=ax.bar(x+(i-(n-1)/2)*width,values,width*.92,color=color,zorder=3)
        if len(labels)*n<=8:
            ax.bar_label(bars,padding=5,fontsize=13,fmt='%g',color=ink)
ax.set_xticks(x, labels, fontsize=11 if len(labels)>8 else 13,rotation=25 if max(map(len,labels))>6 else 0)
ax.yaxis.set_major_locator(matplotlib.ticker.MaxNLocator(5))
ax.margins(y=.18,x=.035)
ax.tick_params(axis="both",length=0,pad=7)
ax.tick_params(axis="y",labelsize=11)
ax.spines[:].set_visible(False)
ax.grid(axis='y',color='#36505b',lw=.7,alpha=.7)
fig.text(.067,.041,data.get('note','')[:88],color=muted,size=10)
fig.savefig('chart.png')
with open('data.csv','w',newline='') as f:
    w=csv.writer(f)
    w.writerow(['Category',*[s["name"] for s in series]])
    for j,label in enumerate(labels): w.writerow([label,*[s["values"][j] for s in series]])
    for s in series: w.writerow(['Source',s['name'],s.get('url','')])
print(json.dumps({'totals':totals if data.get('additive') else [],'peak':[labels[np.argmax(s['values'])] for s in series]}))
