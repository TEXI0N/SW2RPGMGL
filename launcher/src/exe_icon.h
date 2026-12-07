// Extracts the main application icon from a Windows .exe (PE resources RT_GROUP_ICON / RT_ICON),
// so games without an icon.png in their folder still get their own icon in the game list.
// The largest image of the first icon group is used: PNG-compressed icons are returned as PNG bytes,
// classic BMP icons (1/4/8/24/32 bpp with AND mask) are decoded to RGBA here.
#pragma once

#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

struct ExeIcon {
    int w = 0;
    int h = 0;
    std::vector<uint8_t> rgba;  // set for BMP icons
    std::vector<uint8_t> png;   // set for PNG icons (caller decodes)
    uint64_t hash = 0;          // FNV-1a of the raw icon resource (to recognise engine default icons)
};

namespace exe_icon_detail {

inline uint16_t rd16(const uint8_t* p) { return static_cast<uint16_t>(p[0] | (p[1] << 8)); }
inline uint32_t rd32(const uint8_t* p) {
    return static_cast<uint32_t>(p[0]) | (static_cast<uint32_t>(p[1]) << 8) |
           (static_cast<uint32_t>(p[2]) << 16) | (static_cast<uint32_t>(p[3]) << 24);
}

inline bool readAt(FILE* f, long off, void* buf, size_t n) {
    return fseek(f, off, SEEK_SET) == 0 && fread(buf, 1, n, f) == n;
}

struct ResSection {
    std::vector<uint8_t> data;  // raw bytes of the section holding the resource directory
    uint32_t va = 0;            // section virtual address
    uint32_t dirOff = 0;        // offset of the root resource directory inside data
};

// Resource directory entry lookup: id < 0 means "first entry".
inline bool findEntry(const ResSection& rs, uint64_t dirOff, int id, uint32_t& outOffsetToData) {
    const auto& d = rs.data;
    if (dirOff > d.size() || d.size() - dirOff < 16) return false;
    uint16_t named = rd16(&d[dirOff + 12]);
    uint16_t ids = rd16(&d[dirOff + 14]);
    uint32_t total = static_cast<uint32_t>(named) + ids;
    for (uint32_t i = 0; i < total; i++) {
        uint64_t e = dirOff + 16ull + static_cast<uint64_t>(i) * 8ull;
        if (e > d.size() || d.size() - e < 8) return false;
        uint32_t name = rd32(&d[e]);
        uint32_t off = rd32(&d[e + 4]);
        bool isId = (name & 0x80000000u) == 0;
        if (id < 0 || (isId && name == static_cast<uint32_t>(id))) {
            outOffsetToData = off;
            return true;
        }
    }
    return false;
}

// type -> name/id -> first language -> data bytes
inline bool getResource(const ResSection& rs, int type, int id, std::vector<uint8_t>& out) {
    uint32_t off = 0;
    if (!findEntry(rs, rs.dirOff, type, off) || !(off & 0x80000000u)) return false;
    uint64_t nameDir = static_cast<uint64_t>(rs.dirOff) + (off & 0x7FFFFFFFu);
    if (!findEntry(rs, nameDir, id, off) || !(off & 0x80000000u)) return false;
    uint64_t langDir = static_cast<uint64_t>(rs.dirOff) + (off & 0x7FFFFFFFu);
    if (!findEntry(rs, langDir, -1, off) || (off & 0x80000000u)) return false;
    uint64_t de = static_cast<uint64_t>(rs.dirOff) + off;
    if (de > rs.data.size() || rs.data.size() - de < 8) return false;
    uint32_t rva = rd32(&rs.data[de]);
    uint32_t size = rd32(&rs.data[de + 4]);
    if (rva < rs.va) return false;
    uint64_t start = static_cast<uint64_t>(rva - rs.va);
    if (size == 0 || size > 16u * 1024 * 1024 || start > rs.data.size() || rs.data.size() - start < size) return false;
    out.assign(rs.data.begin() + static_cast<long>(start), rs.data.begin() + static_cast<long>(start + size));
    return true;
}

inline bool decodeBmpIcon(const std::vector<uint8_t>& b, ExeIcon& out) {
    if (b.size() < 40) return false;
    uint32_t hdr = rd32(&b[0]);
    if (hdr < 40 || hdr > b.size()) return false;
    int32_t w = static_cast<int32_t>(rd32(&b[4]));
    int32_t h2 = static_cast<int32_t>(rd32(&b[8]));
    uint16_t bpp = rd16(&b[14]);
    uint32_t comp = rd32(&b[16]);
    uint32_t clrUsed = rd32(&b[32]);
    int32_t h = h2 / 2;
    if (w <= 0 || h <= 0 || w > 512 || h > 512 || comp != 0) return false;
    if (bpp != 1 && bpp != 4 && bpp != 8 && bpp != 24 && bpp != 32) return false;
    size_t pos = hdr;
    std::vector<uint8_t> pal;
    if (bpp <= 8) {
        uint32_t n = clrUsed ? clrUsed : (1u << bpp);
        if (n > 256 || pos + n * 4 > b.size()) return false;
        pal.assign(b.begin() + static_cast<long>(pos), b.begin() + static_cast<long>(pos + n * 4));
        pos += n * 4;
    }
    size_t xorStride = ((static_cast<size_t>(w) * bpp + 31) / 32) * 4;
    size_t andStride = ((static_cast<size_t>(w) + 31) / 32) * 4;
    size_t xorSize = xorStride * static_cast<size_t>(h);
    if (pos + xorSize > b.size()) return false;
    bool hasAnd = pos + xorSize + andStride * static_cast<size_t>(h) <= b.size();
    out.w = w;
    out.h = h;
    out.rgba.assign(static_cast<size_t>(w) * h * 4, 0);
    bool anyAlpha = false;
    for (int y = 0; y < h; y++) {
        const uint8_t* row = &b[pos + static_cast<size_t>(h - 1 - y) * xorStride];
        for (int x = 0; x < w; x++) {
            uint8_t r = 0, g = 0, bl = 0, a = 255;
            if (bpp == 32) {
                bl = row[x * 4]; g = row[x * 4 + 1]; r = row[x * 4 + 2]; a = row[x * 4 + 3];
                if (a) anyAlpha = true;
            } else if (bpp == 24) {
                bl = row[x * 3]; g = row[x * 3 + 1]; r = row[x * 3 + 2];
            } else {
                uint32_t idx;
                if (bpp == 8) idx = row[x];
                else if (bpp == 4) idx = (row[x / 2] >> ((x & 1) ? 0 : 4)) & 0x0F;
                else idx = (row[x / 8] >> (7 - (x & 7))) & 1;
                if (idx * 4 + 2 < pal.size()) { bl = pal[idx * 4]; g = pal[idx * 4 + 1]; r = pal[idx * 4 + 2]; }
            }
            uint8_t* o = &out.rgba[(static_cast<size_t>(y) * w + x) * 4];
            o[0] = r; o[1] = g; o[2] = bl; o[3] = a;
        }
    }
    // Without a real alpha channel, transparency comes from the 1-bpp AND mask (1 = transparent).
    if ((bpp != 32 || !anyAlpha) && hasAnd) {
        size_t andPos = pos + xorSize;
        for (int y = 0; y < h; y++) {
            const uint8_t* row = &b[andPos + static_cast<size_t>(h - 1 - y) * andStride];
            for (int x = 0; x < w; x++) {
                bool transparent = (row[x / 8] >> (7 - (x & 7))) & 1;
                out.rgba[(static_cast<size_t>(y) * w + x) * 4 + 3] = transparent ? 0 : 255;
            }
        }
    } else if (bpp == 32 && !anyAlpha) {
        for (size_t i = 3; i < out.rgba.size(); i += 4) out.rgba[i] = 255;
    }
    return true;
}

}  // namespace exe_icon_detail

inline bool loadExeIcon(const std::string& path, ExeIcon& out) {
    using namespace exe_icon_detail;
    FILE* f = fopen(path.c_str(), "rb");
    if (!f) return false;
    bool ok = false;
    do {
        uint8_t dos[64];
        if (!readAt(f, 0, dos, sizeof(dos)) || dos[0] != 'M' || dos[1] != 'Z') break;
        uint32_t peOff = rd32(&dos[0x3C]);
        uint8_t pe[24];
        if (peOff > 16u * 1024 * 1024 || !readAt(f, static_cast<long>(peOff), pe, sizeof(pe))) break;
        if (memcmp(pe, "PE\0\0", 4) != 0) break;
        uint16_t nSections = rd16(&pe[6]);
        uint16_t optSize = rd16(&pe[20]);
        if (nSections == 0 || nSections > 96 || optSize < 96 || optSize > 4096) break;
        std::vector<uint8_t> opt(optSize);
        if (!readAt(f, static_cast<long>(peOff + 24), opt.data(), optSize)) break;
        uint16_t magic = rd16(&opt[0]);
        if (magic != 0x10b && magic != 0x20b) break;
        uint32_t ddBase = magic == 0x20b ? 112 : 96;  // PE32+ / PE32 data directories
        if (ddBase < 4 || ddBase + 3 * 8 > optSize) break;
        uint32_t numDd = rd32(&opt[ddBase - 4]);
        if (numDd < 3) break;
        uint32_t resRva = rd32(&opt[ddBase + 2 * 8]);
        if (resRva == 0) break;
        std::vector<uint8_t> sects(static_cast<size_t>(nSections) * 40);
        if (!readAt(f, static_cast<long>(peOff + 24 + optSize), sects.data(), sects.size())) break;
        ResSection rs;
        bool found = false;
        for (uint16_t i = 0; i < nSections && !found; i++) {
            const uint8_t* s = &sects[static_cast<size_t>(i) * 40];
            uint32_t vsize = rd32(s + 8), va = rd32(s + 12), rawSize = rd32(s + 16), rawPtr = rd32(s + 20);
            uint64_t span = vsize > rawSize ? vsize : rawSize;
            if (resRva >= va && static_cast<uint64_t>(resRva) < static_cast<uint64_t>(va) + span) {
                if (rawSize == 0 || rawSize > 64u * 1024 * 1024) break;
                rs.data.resize(rawSize);
                if (!readAt(f, static_cast<long>(rawPtr), rs.data.data(), rawSize)) break;
                rs.va = va;
                rs.dirOff = resRva - va;
                found = true;
            }
        }
        if (!found) break;
        std::vector<uint8_t> grp;
        if (!getResource(rs, 14 /* RT_GROUP_ICON */, -1, grp) || grp.size() < 6) break;
        uint16_t count = rd16(&grp[4]);
        int bestId = -1, bestW = -1, bestBpp = -1;
        for (uint16_t i = 0; i < count; i++) {
            size_t e = 6 + static_cast<size_t>(i) * 14;
            if (e + 14 > grp.size()) break;
            int w = grp[e] ? grp[e] : 256;
            int bpp = rd16(&grp[e + 6]);
            int id = rd16(&grp[e + 12]);
            if (w > bestW || (w == bestW && bpp > bestBpp)) { bestW = w; bestBpp = bpp; bestId = id; }
        }
        if (bestId < 0) break;
        std::vector<uint8_t> img;
        if (!getResource(rs, 3 /* RT_ICON */, bestId, img) || img.size() < 8) break;
        uint64_t h = 0xcbf29ce484222325ull;
        for (uint8_t c : img) h = (h ^ c) * 0x100000001b3ull;
        out.hash = h;
        static const uint8_t pngSig[8] = {0x89, 'P', 'N', 'G', '\r', '\n', 0x1A, '\n'};
        if (memcmp(img.data(), pngSig, 8) == 0) {
            out.png = std::move(img);
            ok = true;
        } else {
            ok = decodeBmpIcon(img, out);
        }
    } while (false);
    fclose(f);
    return ok;
}
