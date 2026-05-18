/**
 * sg-parser.js
 * JavaScript port of the SGreader C++ library by Pecunia / lclarkmichalek.
 * Parses .sg2 / .sg3 index files and .555 raw pixel data files.
 *
 * SG File format (Little-Endian):
 *   Header  : 680 bytes
 *   Bitmaps : N × 200 bytes (each bitmap record)
 *   Images  : M × 64 bytes (each image record, +8 bytes for SG3 D6 alpha)
 *
 * .555 Format: raw 16-bit RGB555 pixels (or RLE-compressed sprite streams)
 */

'use strict';

/* ─────────────────────────────────────────────
   CONSTANTS
───────────────────────────────────────────── */
const SG_HEADER_SIZE       = 680;
const SG_BITMAP_RECORD_SIZE = 200;
// Image record sizes
const SG_IMAGE_RECORD_SIZE_NOALPHA = 64;
const SG_IMAGE_RECORD_SIZE_ALPHA   = 72;   // D6+ adds 8 bytes

const ISOMETRIC_TILE_WIDTH  = 58;
const ISOMETRIC_TILE_HEIGHT = 30;
const ISOMETRIC_TILE_BYTES  = 1800;
const ISOMETRIC_LARGE_TILE_WIDTH  = 78;
const ISOMETRIC_LARGE_TILE_HEIGHT = 40;
const ISOMETRIC_LARGE_TILE_BYTES  = 3200;

const IMAGE_TYPE_NAMES = {
  0:   'Plain',
  1:   'Plain',
  10:  'Plain',
  12:  'Plain',
  13:  'Plain',
  30:  'Isometric',
  256: 'Sprite',
  257: 'Sprite',
  276: 'Sprite',
};

/* ─────────────────────────────────────────────
   BINARY READER HELPER
───────────────────────────────────────────── */
class BinaryReader {
  constructor(buffer) {
    this.view   = new DataView(buffer);
    this.offset = 0;
  }

  seek(pos)     { this.offset = pos; }
  skip(n)       { this.offset += n; }
  get pos()     { return this.offset; }

  readU8()      { return this.view.getUint8(this.offset++); }
  readU16()     { const v = this.view.getUint16(this.offset, true); this.offset += 2; return v; }
  readU32()     { const v = this.view.getUint32(this.offset, true); this.offset += 4; return v; }
  readI16()     { const v = this.view.getInt16(this.offset, true);  this.offset += 2; return v; }
  readI32()     { const v = this.view.getInt32(this.offset, true);  this.offset += 4; return v; }

  readBytes(n) {
    const bytes = new Uint8Array(this.view.buffer, this.offset, n);
    this.offset += n;
    return bytes;
  }

  readString(n) {
    const bytes = this.readBytes(n);
    let str = '';
    for (let i = 0; i < bytes.length; i++) {
      if (bytes[i] === 0) break;
      str += String.fromCharCode(bytes[i]);
    }
    return str;
  }
}

/* ─────────────────────────────────────────────
   SG HEADER  (first 680 bytes)
───────────────────────────────────────────── */
class SgHeader {
  constructor(r) {
    this.sg_filesize    = r.readU32();
    this.version        = r.readU32();
    this.unknown1       = r.readU32();
    this.max_image_records = r.readI32();
    this.num_image_records = r.readI32();
    this.num_bitmap_records = r.readI32();
    this.num_bitmap_records_without_system = r.readI32();
    this.total_filesize = r.readU32();
    this.filesize_555   = r.readU32();
    this.filesize_external = r.readU32();
    // seek past remainder of header
    r.seek(SG_HEADER_SIZE);
  }

  get isSG2() { return this.version === 0xd3; }
  get isSG3() { return this.version === 0xd5 || this.version === 0xd6; }
  get hasAlpha() { return this.version >= 0xd6; }
  get maxBitmaps() { return this.isSG2 ? 100 : 200; }
}

/* ─────────────────────────────────────────────
   SG BITMAP RECORD  (200 bytes each)
───────────────────────────────────────────── */
class SgBitmapRecord {
  constructor(r) {
    this.filename  = r.readString(65);   // 65 bytes, null-terminated
    this.comment   = r.readString(51);   // 51 bytes
    this.width     = r.readU32();
    this.height    = r.readU32();
    this.numImages = r.readU32();
    this.startIndex= r.readU32();
    this.endIndex  = r.readU32();
    r.skip(64);  // padding / unknown
  }
}

/* ─────────────────────────────────────────────
   SG IMAGE RECORD  (64 or 72 bytes each)
───────────────────────────────────────────── */
class SgImageRecord {
  constructor(r, includeAlpha) {
    this.offset              = r.readU32();
    this.length              = r.readU32();
    this.uncompressed_length = r.readU32();
    r.skip(4);                            // 4 zero bytes
    this.invert_offset       = r.readI32();
    this.width               = r.readI16();
    this.height              = r.readI16();
    r.skip(26);                           // 26 unknown bytes
    this.type                = r.readU16();
    this.flags               = r.readBytes(4);  // flags[0] = external
    this.bitmap_id           = r.readU8();
    r.skip(7);                            // 3 bytes + 4 zero

    if (includeAlpha) {
      this.alpha_offset = r.readU32();
      this.alpha_length = r.readU32();
    } else {
      this.alpha_offset = 0;
      this.alpha_length = 0;
    }
  }

  get isExternal() { return this.flags[0] !== 0; }
  get typeName()   { return IMAGE_TYPE_NAMES[this.type] || `Unknown(${this.type})`; }
}

/* ─────────────────────────────────────────────
   MAIN SG FILE PARSER
───────────────────────────────────────────── */
class SgFile {
  /**
   * @param {ArrayBuffer} sgBuffer   - Contents of the .sg2 / .sg3 file
   * @param {string}      filename   - Original filename (used for 555 lookup key)
   */
  constructor(sgBuffer, filename) {
    this.filename     = filename;
    this.basename     = filename.replace(/\.[^.]+$/, '');
    this.bitmaps      = [];
    this.images       = [];
    this.error        = null;

    this._parse(sgBuffer);
  }

  _parse(buffer) {
    const r = new BinaryReader(buffer);
    const header = new SgHeader(r);
    this.header = header;

    if (!this._checkVersion(buffer.byteLength)) {
      this.error = `Unsupported SG version 0x${header.version.toString(16)} or wrong filesize`;
      return;
    }

    // Read bitmap records
    for (let i = 0; i < header.num_bitmap_records; i++) {
      this.bitmaps.push(new SgBitmapRecord(r));
    }

    // Seek past ALL bitmap record slots (always maxBitmaps slots reserved)
    r.seek(SG_HEADER_SIZE + header.maxBitmaps * SG_BITMAP_RECORD_SIZE);

    // Read image records
    const includeAlpha = header.hasAlpha;
    // Skip dummy record #0
    new SgImageRecord(r, includeAlpha);

    for (let i = 0; i < header.num_image_records; i++) {
      const rec = new SgImageRecord(r, includeAlpha);
      this.images.push({ id: i + 1, rec, invertedFrom: null });

      // Handle invert offset
      if (rec.invert_offset < 0) {
        const srcIdx = i + rec.invert_offset;
        if (srcIdx >= 0) {
          this.images[i].invertedFrom = srcIdx;
        }
      }
    }

    // Single-bitmap optimisation check
    if (this.bitmaps.length > 1 && this.images.length === this.bitmaps[0].numImages) {
      // Only first bitmap is actually used
      this.bitmaps = [this.bitmaps[0]];
    }
  }

  _checkVersion(actualSize) {
    const h = this.header;
    if (h.version === 0xd3) {
      return h.sg_filesize === 74480 || h.sg_filesize === 522680;
    } else if (h.version === 0xd5 || h.version === 0xd6) {
      return h.sg_filesize === 74480 || actualSize === h.sg_filesize;
    }
    return false;
  }

  /** Return images belonging to a specific bitmap index */
  imagesForBitmap(bitmapIdx) {
    return this.images.filter(img => img.rec.bitmap_id === bitmapIdx);
  }

  /** Human-readable bitmap label */
  bitmapLabel(idx) {
    const b = this.bitmaps[idx];
    if (!b) return `Bitmap ${idx}`;
    const name = b.filename.replace(/\.bmp$/i, '') || `Bitmap ${idx}`;
    return name;
  }
}

/* ─────────────────────────────────────────────
   IMAGE RENDERER
   Accepts a SgFile + a Map<string, ArrayBuffer> of 555 files
   Renders one image record onto an ImageData / canvas.
───────────────────────────────────────────── */
class SgImageRenderer {
  /**
   * @param {SgFile} sgFile
   * @param {Map<string, ArrayBuffer>} fileMap555  key = lowercase filename (no path)
   */
  constructor(sgFile, fileMap555) {
    this.sgFile    = sgFile;
    this.fileMap   = fileMap555;
  }

  /** Render image at global index `imageIdx`.
   *  Returns {canvas, error} */
  render(imageIdx) {
    const imgObj = this.sgFile.images[imageIdx];
    if (!imgObj) return { canvas: null, error: 'Image index out of range' };

    // If this image is inverted, use the source record's data but flip horizontally
    let workRec  = imgObj.rec;
    let doInvert = false;
    if (imgObj.invertedFrom !== null) {
      const src = this.sgFile.images[imgObj.invertedFrom];
      if (src) { workRec = src.rec; doInvert = true; }
    }

    if (workRec.width <= 0 || workRec.height <= 0) {
      return { canvas: null, error: `Invalid size: ${workRec.width}×${workRec.height}` };
    }
    if (workRec.length <= 0) {
      return { canvas: null, error: 'No pixel data' };
    }

    // Find the correct .555 buffer
    const buf555 = this._get555Buffer(workRec, imgObj.rec.bitmap_id);
    if (!buf555) {
      return { canvas: null, error: 'Missing .555 file — drop it in the sidebar' };
    }

    // Extract the raw bytes for this image
    const dataOffset = workRec.offset - (workRec.isExternal ? 1 : 0);
    const dataLength = workRec.length + workRec.alpha_length;

    if (dataOffset < 0 || dataOffset + dataLength > buf555.byteLength) {
      return { canvas: null, error: `Offset ${dataOffset} out of bounds in 555 file (size ${buf555.byteLength})` };
    }

    const pixelBytes = new Uint8Array(buf555, dataOffset, dataLength);

    // Create canvas + ImageData
    const canvas = document.createElement('canvas');
    canvas.width  = workRec.width;
    canvas.height = workRec.height;
    const ctx     = canvas.getContext('2d');
    const imgData = ctx.createImageData(workRec.width, workRec.height);
    const pixels  = imgData.data;  // RGBA Uint8ClampedArray

    try {
      switch (workRec.type) {
        case 0: case 1: case 10: case 12: case 13:
          this._drawPlain(pixels, workRec, pixelBytes);
          break;
        case 30:
          this._drawIsometric(pixels, workRec, pixelBytes);
          break;
        case 256: case 257: case 276:
          this._drawSprite(pixels, workRec, pixelBytes);
          break;
        default:
          return { canvas: null, error: `Unknown image type: ${workRec.type}` };
      }

      if (workRec.alpha_length > 0) {
        const alphaBytes = new Uint8Array(buf555, dataOffset + workRec.length, workRec.alpha_length);
        this._applyAlpha(pixels, workRec, alphaBytes);
      }
    } catch (e) {
      return { canvas: null, error: e.message };
    }

    ctx.putImageData(imgData, 0, 0);

    if (doInvert) {
      // Mirror horizontally
      const tmp = document.createElement('canvas');
      tmp.width = canvas.width; tmp.height = canvas.height;
      const tc  = tmp.getContext('2d');
      tc.translate(canvas.width, 0);
      tc.scale(-1, 1);
      tc.drawImage(canvas, 0, 0);
      return { canvas: tmp, error: null };
    }

    return { canvas, error: null };
  }

  /* ─── 555 buffer lookup ─── */
  _get555Buffer(rec, bitmapId) {
    // First try: same base name as the .sg file
    const sgBase = this.sgFile.basename.toLowerCase();
    const key1   = sgBase + '.555';
    if (this.fileMap.has(key1)) return this.fileMap.get(key1);

    // Second try: the filename stored in the bitmap record
    const bmp = this.sgFile.bitmaps[bitmapId];
    if (bmp) {
      const bmpName = bmp.filename.replace(/\.bmp$/i, '').toLowerCase() + '.555';
      if (this.fileMap.has(bmpName)) return this.fileMap.get(bmpName);
    }

    // Third try: any loaded 555 file (single file mode)
    if (this.fileMap.size === 1) {
      return this.fileMap.values().next().value;
    }

    return null;
  }

  /* ─── RGB555 → RGBA ─── */
  _set555Pixel(pixels, w, x, y, color16) {
    // Transparent pink = 0xF81F  →  skip (leave transparent)
    if (color16 === 0xf81f) return;

    const idx = (y * w + x) * 4;
    // R: bits 10-14 → expand to 8 bits
    pixels[idx]     = ((color16 & 0x7c00) >> 7) | ((color16 & 0x7000) >> 12);
    // G: bits 5-9
    pixels[idx + 1] = ((color16 & 0x03e0) >> 2) | ((color16 & 0x0300) >> 8);
    // B: bits 0-4
    pixels[idx + 2] = ((color16 & 0x001f) << 3) | ((color16 & 0x001c) >> 2);
    pixels[idx + 3] = 255; // fully opaque
  }

  /* ─── PLAIN image ─── */
  _drawPlain(pixels, rec, buf) {
    const w = rec.width, h = rec.height;
    let i = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++, i += 2) {
        const color = buf[i] | (buf[i + 1] << 8);
        this._set555Pixel(pixels, w, x, y, color);
      }
    }
  }

  /* ─── ISOMETRIC image ─── */
  _drawIsometric(pixels, rec, buf) {
    this._drawIsometricBase(pixels, rec, buf);
    const spriteStart = rec.uncompressed_length;
    const spriteLen   = rec.length - rec.uncompressed_length;
    if (spriteLen > 0) {
      this._drawTransparent(pixels, rec.width, buf.subarray(spriteStart), spriteLen);
    }
  }

  _drawIsometricBase(pixels, rec, buf) {
    const w      = rec.width;
    const height = Math.floor((w + 2) / 2);
    const hOff   = rec.height - height;

    let size     = rec.flags[3];
    let tileBytes, tileH, tileW;

    if (size === 0) {
      if (height % ISOMETRIC_TILE_HEIGHT === 0) size = height / ISOMETRIC_TILE_HEIGHT;
      else if (height % ISOMETRIC_LARGE_TILE_HEIGHT === 0) size = height / ISOMETRIC_LARGE_TILE_HEIGHT;
    }

    if (ISOMETRIC_TILE_HEIGHT * size === height) {
      tileBytes = ISOMETRIC_TILE_BYTES;
      tileH     = ISOMETRIC_TILE_HEIGHT;
      tileW     = ISOMETRIC_TILE_WIDTH;
    } else if (ISOMETRIC_LARGE_TILE_HEIGHT * size === height) {
      tileBytes = ISOMETRIC_LARGE_TILE_BYTES;
      tileH     = ISOMETRIC_LARGE_TILE_HEIGHT;
      tileW     = ISOMETRIC_LARGE_TILE_WIDTH;
    } else {
      throw new Error(`Unknown isometric tile size (height=${height}, size=${size})`);
    }

    if ((w + 2) * height !== rec.uncompressed_length) {
      throw new Error(`Isometric data length mismatch: expected ${(w+2)*height}, got ${rec.uncompressed_length}`);
    }

    let tileIdx = 0;
    let yOff    = hOff;

    for (let row = 0; row < (size + (size - 1)); row++) {
      const cols  = row < size ? row + 1 : 2 * size - row - 1;
      let xOff    = (row < size ? (size - row - 1) : (row - size + 1)) * tileH;

      for (let col = 0; col < cols; col++, tileIdx++) {
        this._drawIsometricTile(
          pixels, rec.width,
          buf.subarray(tileIdx * tileBytes),
          xOff, yOff, tileW, tileH
        );
        xOff += tileW + 2;
      }
      yOff += Math.floor(tileH / 2);
    }
  }

  _drawIsometricTile(pixels, imgW, buf, ox, oy, tileW, tileH) {
    const halfH = Math.floor(tileH / 2);
    let i = 0;

    for (let y = 0; y < halfH; y++) {
      const start = tileH - 2 * (y + 1);
      const end   = tileW - start;
      for (let x = start; x < end; x++, i += 2) {
        const color = (buf[i + 1] << 8) | buf[i];
        this._set555Pixel(pixels, imgW, ox + x, oy + y, color);
      }
    }
    for (let y = halfH; y < tileH; y++) {
      const start = 2 * y - tileH;
      const end   = tileW - start;
      for (let x = start; x < end; x++, i += 2) {
        const color = (buf[i + 1] << 8) | buf[i];
        this._set555Pixel(pixels, imgW, ox + x, oy + y, color);
      }
    }
  }

  /* ─── SPRITE (RLE transparent) ─── */
  _drawSprite(pixels, rec, buf) {
    this._drawTransparent(pixels, rec.width, buf, rec.length);
  }

  _drawTransparent(pixels, w, buf, length) {
    let i = 0, x = 0, y = 0;
    while (i < length) {
      const c = buf[i++];
      if (c === 255) {
        // Skip `buf[i]` pixels
        x += buf[i++];
        while (x >= w) { y++; x -= w; }
      } else {
        // c pixels of actual data follow
        for (let j = 0; j < c; j++, i += 2) {
          const color = buf[i] | (buf[i + 1] << 8);
          this._set555Pixel(pixels, w, x, y, color);
          x++;
          if (x >= w) { y++; x = 0; }
        }
      }
    }
  }

  /* ─── ALPHA MASK (D6+ SG3) ─── */
  _applyAlpha(pixels, rec, buf) {
    const w = rec.width;
    const len = rec.alpha_length;
    let i = 0, x = 0, y = 0;

    while (i < len) {
      const c = buf[i++];
      if (c === 255) {
        x += buf[i++];
        while (x >= w) { y++; x -= w; }
      } else {
        for (let j = 0; j < c; j++, i++) {
          // Only bottom 5 bits used, expanded to 8 bits
          const alpha = ((buf[i] & 0x1f) << 3) | ((buf[i] & 0x1c) >> 2);
          const idx   = (y * w + x) * 4;
          pixels[idx + 3] = alpha;
          x++;
          if (x >= w) { y++; x = 0; }
        }
      }
    }
  }
}

/* ─────────────────────────────────────────────
   EXPORTS  (global-style for non-module usage)
───────────────────────────────────────────── */
window.SgFile          = SgFile;
window.SgImageRenderer = SgImageRenderer;
