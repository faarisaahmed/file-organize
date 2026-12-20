#!/bin/bash
# Dev-time vendoring: copies prebuilt ESM/WASM out of node_modules and downloads model files ONCE,
# so that the static site (site/) is fully self-contained. Nothing here runs in the browser.
# Usage: tools/vendor.sh   (run from the spike dir, after `npm install`)
set -euo pipefail
cd "$(dirname "$0")/.."
NM=node_modules; V=site/vendor; M=site/models
dl() { # dl <url> <dest>  (skip if present)
  [ -s "$2" ] || { mkdir -p "$(dirname "$2")"; echo "GET $1"; curl -fsSL --retry 3 -o "$2.part" "$1" && mv "$2.part" "$2"; }
}

# ---- tesseract.js 7.0.0 -------------------------------------------------------------------
mkdir -p $V/tesseract/core $V/tesseract/lang/{fast,best_int,best}
cp $NM/tesseract.js/dist/tesseract.esm.min.js $NM/tesseract.js/dist/worker.min.js $V/tesseract/
# LSTM-only cores (we never use the legacy engine). The *.wasm.js files embed the wasm (base64);
# the worker picks relaxedsimd > simd > plain by feature detection, so ship all three.
cp $NM/tesseract.js-core/tesseract-core-{relaxedsimd-lstm,simd-lstm,lstm}.wasm.js $V/tesseract/core/
# language data: "best_int" is what tesseract.js uses by default (integerised best LSTM, from the npm pkg)
cp "$NM/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz" $V/tesseract/lang/best_int/
dl https://github.com/tesseract-ocr/tessdata_fast/raw/4.1.0/eng.traineddata $V/tesseract/lang/fast/eng.traineddata
dl https://github.com/tesseract-ocr/tessdata_best/raw/4.1.0/eng.traineddata $V/tesseract/lang/best/eng.traineddata
dl https://github.com/tesseract-ocr/tessdata_fast/raw/4.1.0/osd.traineddata $V/tesseract/lang/fast/osd.traineddata
for d in fast best; do [ -s $V/tesseract/lang/$d/eng.traineddata.gz ] || gzip -9 -k $V/tesseract/lang/$d/eng.traineddata; done
# OSD (orientation detection) needs the LEGACY engine -> needs a non "-lstm" core + osd.traineddata
cp $NM/tesseract.js-core/tesseract-core-{relaxedsimd,simd}.wasm.js $V/tesseract/core/
[ -s $V/tesseract/lang/fast/osd.traineddata.gz ] || gzip -9 -k $V/tesseract/lang/fast/osd.traineddata
cp $V/tesseract/lang/fast/osd.traineddata.gz $V/tesseract/lang/best_int/ 2>/dev/null || true

# ---- onnxruntime-web 1.31.1 ---------------------------------------------------------------
mkdir -p $V/ort
cp $NM/onnxruntime-web/dist/ort.wasm.min.mjs $NM/onnxruntime-web/dist/ort.webgpu.min.mjs $NM/onnxruntime-web/dist/ort.all.min.mjs $V/ort/
cp $NM/onnxruntime-web/dist/ort-wasm-simd-threaded*.{mjs,wasm} $V/ort/

# ---- PP-OCR models (ONNX exports published by the RapidOCR project; Apache-2.0) ------------
R=https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/onnx
dl $R/PP-OCRv5/det/ch_PP-OCRv5_det_mobile.onnx                 $M/ppocr/PP-OCRv5_mobile_det.onnx
dl $R/PP-OCRv5/rec/en_PP-OCRv5_rec_mobile.onnx                 $M/ppocr/en_PP-OCRv5_mobile_rec.onnx
dl $R/PP-OCRv5/rec/latin_PP-OCRv5_rec_mobile.onnx              $M/ppocr/latin_PP-OCRv5_mobile_rec.onnx
dl $R/PP-OCRv5/rec/ch_PP-OCRv5_rec_mobile.onnx                 $M/ppocr/PP-OCRv5_mobile_rec.onnx
dl $R/PP-OCRv4/rec/en_PP-OCRv4_rec_mobile.onnx                 $M/ppocr/en_PP-OCRv4_mobile_rec.onnx
dl $R/PP-OCRv4/cls/ch_ppocr_mobile_v2.0_cls_mobile.onnx        $M/ppocr/ch_ppocr_mobile_v2.0_cls.onnx
# The CTC alphabet of each recognition model lives in the ONNX metadata. Extract it (ort-web cannot read custom
# metadata) instead of downloading PaddleOCR's dict files, which do NOT match these exports for `latin`.
for m in en_PP-OCRv5_mobile_rec latin_PP-OCRv5_mobile_rec PP-OCRv5_mobile_rec en_PP-OCRv4_mobile_rec; do
  [ -s $M/ppocr/$m.chars.json ] || python3 tools/onnx_meta.py $M/ppocr/$m.onnx $M/ppocr/$m.chars.json 2>/dev/null
done

# ---- video: mediabunny 1.66.8 (demux mp4/mov/webm/mkv + WebCodecs decode; single-file ESM, MPL-2.0) ----
mkdir -p $V/mediabunny $V/ffmpeg/core $V/ffmpeg/util
cp $NM/mediabunny/dist/bundles/mediabunny.min.mjs $V/mediabunny/
# ---- ffmpeg.wasm 0.12.15 + core 0.12.10 (comparison only; core is GPL-2.0-or-later and 32 MB) ----
cp $NM/@ffmpeg/ffmpeg/dist/esm/*.js $V/ffmpeg/
cp $NM/@ffmpeg/util/dist/esm/*.js $V/ffmpeg/util/
cp $NM/@ffmpeg/core/dist/esm/ffmpeg-core.js $NM/@ffmpeg/core/dist/esm/ffmpeg-core.wasm $V/ffmpeg/core/

# ---- image labels: transformers.js 4.3.2 (bundles the ORT *JS*; its WASM must be self-hosted next to it) ----
mkdir -p $V/transformers
T=$NM/@huggingface/transformers
cp $T/dist/transformers.min.js $V/transformers/
# transformers.js 4.3.2 pins onnxruntime-web 1.31.0-dev.20260914 and asks for the "asyncify" build. The wasm MUST
# come from that exact version (nested node_modules), not from the top-level onnxruntime-web.
cp $T/node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.mjs $T/node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.wasm $V/transformers/
HF=https://huggingface.co
hfget() { # hfget <repo> <file...>   -> site/models/<repo>/<file>   (the layout transformers.js expects for local models)
  local repo=$1; shift; for f in "$@"; do dl "$HF/$repo/resolve/main/$f" "$M/$repo/$f"; done
}
hfget onnx-community/mobilenetv4_conv_small.e2400_r224_in1k config.json preprocessor_config.json onnx/model_quantized.onnx onnx/model.onnx
hfget Xenova/mobileclip_s0 config.json preprocessor_config.json tokenizer.json tokenizer_config.json \
      onnx/vision_model_quantized.onnx onnx/vision_model_fp16.onnx onnx/vision_model.onnx onnx/text_model_quantized.onnx onnx/text_model.onnx
hfget Xenova/clip-vit-base-patch32 config.json preprocessor_config.json tokenizer.json tokenizer_config.json \
      onnx/vision_model_quantized.onnx onnx/text_model_quantized.onnx
hfget onnx-community/TinyCLIP-ViT-8M-16-Text-3M-YFCC15M-ONNX config.json preprocessor_config.json tokenizer.json tokenizer_config.json \
      onnx/model_quantized.onnx onnx/model.onnx

# ---- image decoding fallbacks (part 4) ------------------------------------------------------------------
mkdir -p $V/decode/libraw
cp $NM/libheif-js/libheif-wasm/libheif-bundle.mjs $V/decode/            # libheif-js 1.23.7 ESM, wasm embedded (LGPL-3.0)
# utif 3.1.0 is a classic script that needs a global `pako` -> bundle both into one ESM file at dev time
echo "export { default } from 'utif';" > tools/utif-entry.mjs
npx esbuild tools/utif-entry.mjs --bundle --format=esm --minify --outfile=$V/decode/utif.mjs
cp $NM/libraw-wasm/dist/{index.js,worker.js,libraw.js,libraw.wasm} $V/decode/libraw/   # libraw-wasm 1.6.0 (ISC; LibRaw itself LGPL-2.1/CDDL)
cp $NM/exifr/dist/full.esm.mjs $V/decode/exifr.full.mjs                # exifr 7.1.3 (full: HEIC/AVIF/PNG/TIFF/DNG + GPS)
cp $NM/exifr/dist/lite.esm.mjs $V/decode/exifr.lite.mjs
echo; echo "== self-hosted asset sizes (bytes) =="
find $V $M -type f | sort | while read f; do printf "%10d  %s\n" "$(stat -f%z "$f")" "$f"; done
