# 用法: uv run --with edge-tts python tts.py in.json outdir   in.json: {"voice","rate","says":[...]}
# 每段旁白输出 N.mp3，并把逐词时间写到 words.json（字幕按真实发音时间切）
import asyncio, json, sys, os
import edge_tts

async def one(i, text, voice, rate, out):
    for attempt in range(4):
        try:
            c = edge_tts.Communicate(text, voice, rate=rate, boundary="WordBoundary")
            words, audio = [], b""
            async for ch in c.stream():
                if ch["type"] == "audio":
                    audio += ch["data"]
                elif ch["type"] == "WordBoundary":
                    words.append({"t": ch["offset"] / 1e7, "d": ch["duration"] / 1e7, "w": ch["text"]})
            assert audio and words
            open(os.path.join(out, f"{i}.mp3"), "wb").write(audio)
            return words
        except Exception as e:
            if attempt == 3: raise
            await asyncio.sleep(2)

async def main():
    j = json.load(open(sys.argv[1])); out = sys.argv[2]
    res = [await one(i, s, j["voice"], j["rate"], out) for i, s in enumerate(j["says"])]
    json.dump(res, open(os.path.join(out, "words.json"), "w"), ensure_ascii=False)

asyncio.run(main())
