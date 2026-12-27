// Plays a game straight from its <Game>.sw2zip (or <Game>.part1.sw2zip, .part2 ...), without unpacking it.
//
// Every engine opens its files through newlib (fopen / stat / opendir), which hands each path to the "sdmc:" device.
// This header puts itself in front of that device: below games/<Game>/ the files of the archive show up as if they
// were unpacked there. The archive is only ever read; everything a game writes (saves, settings) goes to the real
// folder games/<Game>/, and a real file always wins over the one in the archive. So saves are normal files, and a
// newer archive can replace the old one without touching them.
//
//  - Only stored (uncompressed) entries work: that is what make-ftp-safe-pack.bat makes. Anything else: not mounted,
//    the launcher offers to unpack it.
//  - The real folder carries the marker file ".sw2zip". A folder without it is a normal, unpacked game: never mixed.
//  - Files of the archive a game deletes are noted in ".sw2zip-deleted".
//  - The device is only replaced when there is something to mount. For other games nothing changes.
//  - fsFs* / fsDir* calls of libnx do not pass through here: code that lists folders with them asks sw2zip_covers().
//
// Include it in ONE source file per program. With SW2ZIP_AUTOMOUNT it mounts the game named in the program's arguments
// before main() (no file may be open yet when the device is replaced).
// Tested on the PC by scripts/test-zipfs.sh (SW2ZIP_HOST).
#pragma once

#include <atomic>
#include <cerrno>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <fcntl.h>
#include <map>
#include <mutex>
#include <new>
#include <set>
#include <string>
#include <sys/stat.h>
#include <unordered_map>
#include <vector>

#ifdef SW2ZIP_HOST
#include "iosupport_host.h"
#include <unistd.h>
#else
#include <switch.h>
#include <sys/iosupport.h>
#include <unistd.h>
#endif

namespace sw2zip {

constexpr const char* kMarker = ".sw2zip";
constexpr const char* kDeleted = ".sw2zip-deleted";
constexpr size_t kHead = 64;  // our part of a file / folder handle; the SD card device's own follows

// ---- one archive file ----
struct Part {
    std::atomic<int> refs{1};
    uint64_t size = 0;
#ifdef SW2ZIP_HOST
    int fd = -1;
    bool open(const std::string& p) {
        fd = ::open(hostPath(p.c_str()).c_str(), O_RDONLY);
        struct stat st {};
        if (fd < 0 || ::fstat(fd, &st) != 0) return false;
        size = static_cast<uint64_t>(st.st_size);
        return true;
    }
    int64_t readSome(uint64_t off, void* buf, size_t n) { return ::pread(fd, buf, n, static_cast<off_t>(off)); }
    void close() {
        if (fd >= 0) ::close(fd);
        fd = -1;
    }
#else
    FsFile f {};
    bool isOpen = false;
    bool open(const std::string& p) {
        FsFileSystem* fs = nullptr;
        char path[FS_MAX_PATH];
        if (fsdevTranslatePath(p.c_str(), &fs, path) == -1 || !fs) return false;
        if (R_FAILED(fsFsOpenFile(fs, path, FsOpenMode_Read, &f))) return false;
        isOpen = true;
        s64 s = 0;
        if (R_FAILED(fsFileGetSize(&f, &s))) return false;
        size = static_cast<uint64_t>(s);
        return true;
    }
    int64_t readSome(uint64_t off, void* buf, size_t n) {
        if (!isOpen) return -1;
        u64 got = 0;
        if (R_SUCCEEDED(fsFileRead(&f, static_cast<s64>(off), buf, n, FsReadOption_None, &got))) {
            return static_cast<int64_t>(got);
        }
        // memory the file service cannot write to (GPU mappings): through a buffer of our own, like libnx does
        const size_t kStep = 64 * 1024;
        char* tmp = static_cast<char*>(malloc(kStep));
        if (!tmp) return -1;
        size_t done = 0;
        bool ok = true;
        while (done < n) {
            const size_t want = n - done < kStep ? n - done : kStep;
            if (R_FAILED(fsFileRead(&f, static_cast<s64>(off + done), tmp, want, FsReadOption_None, &got))) {
                ok = done > 0;
                break;
            }
            memcpy(static_cast<char*>(buf) + done, tmp, got);
            done += got;
            if (got < want) break;
        }
        free(tmp);
        return ok ? static_cast<int64_t>(done) : -1;
    }
    void close() {
        if (isOpen) fsFileClose(&f);
        isOpen = false;
    }
#endif
    bool readAll(uint64_t off, void* buf, size_t n) {
        size_t done = 0;
        while (done < n) {
            const int64_t got = readSome(off + done, static_cast<char*>(buf) + done, n - done);
            if (got <= 0) return false;
            done += static_cast<size_t>(got);
        }
        return true;
    }
    void ref() { refs.fetch_add(1); }
    void unref() {
        if (refs.fetch_sub(1) == 1) {
            close();
            delete this;
        }
    }
};

struct Node {
    std::string name;             // as in the archive
    bool dir = false;
    int part = 0;
    uint64_t header = 0;          // the entry's local header
    uint64_t size = 0;
    int64_t data = -1;            // where its bytes start (read from the local header when first opened)
    int64_t mtime = 0;
    std::vector<uint32_t> kids;   // folders
};

struct Real {
    std::string rel;              // as on the card
    bool dir = false;
};

struct Mount {
    std::string root;             // "/switch/SW2RPGMGL/games/<Game>"
    std::string rootKey;          // the same in lower case
    std::vector<std::string> partPaths;
    std::vector<uint64_t> partSizes;
    std::vector<Part*> parts;
    std::vector<Node> nodes;      // [0]: the game folder
    std::unordered_map<std::string, uint32_t> index;  // lower-case path in the game folder -> node
    std::map<std::string, Real> real;                 // what is really in games/<Game>/ (lower-case path)
    std::set<std::string> gone;                       // archive entries the game deleted
    bool rootReal = false;
    size_t files = 0;
    ~Mount() { for (Part* p : parts) p->unref(); }
};

struct State {
    std::mutex mu;
    std::vector<Mount*> mounts;
    const devoptab_t* orig = nullptr;
    devoptab_t dev {};
    std::string cwd = "/";
};
inline State& state() {
    static State* s = new State();  // never destroyed: files may be used until the very end
    return *s;
}

// ASCII only: names in an archive from make-ftp-safe are ASCII, and FAT compares them without case.
inline std::string lower(std::string s) {
    for (char& c : s) if (c >= 'A' && c <= 'Z') c = static_cast<char>(c + 32);
    return s;
}

// "sdmc:/a//b/../c/" or "c" (from the current folder) -> "/a/c"
inline std::string absPath(const State& s, const char* path) {
    const char* p = path;
    if (const char* colon = strchr(p, ':')) p = colon + 1;
    std::string in = *p == '/' ? std::string(p) : s.cwd + "/" + p;
    std::vector<std::pair<size_t, size_t>> parts;
    size_t at = 0;
    while (at < in.size()) {
        size_t end = in.find('/', at);
        if (end == std::string::npos) end = in.size();
        const size_t n = end - at;
        if (n == 2 && in[at] == '.' && in[at + 1] == '.') {
            if (!parts.empty()) parts.pop_back();
        } else if (n > 0 && !(n == 1 && in[at] == '.')) {
            parts.emplace_back(at, n);
        }
        at = end + 1;
    }
    std::string out;
    out.reserve(in.size());
    for (const auto& [a, n] : parts) {
        out += '/';
        out.append(in, a, n);
    }
    return out.empty() ? "/" : out;
}

// The mounted game a path is in; *rel = the rest ("" for the game folder itself).
inline Mount* find(State& s, const std::string& abs, std::string* rel) {
    if (s.mounts.empty()) return nullptr;
    const std::string low = lower(abs);
    for (Mount* m : s.mounts) {
        const size_t n = m->rootKey.size();
        if (low.compare(0, n, m->rootKey) != 0) continue;
        if (low.size() == n) {
            rel->clear();
            return m;
        }
        if (low[n] != '/') continue;
        *rel = abs.substr(n + 1);
        return m;
    }
    return nullptr;
}

inline Node* zipNode(Mount* m, const std::string& key) {
    if (!m->gone.empty() && m->gone.count(key)) return nullptr;
    auto it = m->index.find(key);
    return it == m->index.end() ? nullptr : &m->nodes[it->second];
}
inline Real* realNode(Mount* m, const std::string& key) {
    auto it = m->real.find(key);
    return it == m->real.end() ? nullptr : &it->second;
}
inline std::string parentOf(const std::string& rel) {
    const size_t sl = rel.rfind('/');
    return sl == std::string::npos ? std::string() : rel.substr(0, sl);
}
inline std::string baseOf(const std::string& rel) {
    const size_t sl = rel.rfind('/');
    return sl == std::string::npos ? rel : rel.substr(sl + 1);
}
inline bool isOwnFile(const std::string& key) { return key == kMarker || key == kDeleted; }

// Where rel is (or would be) on the card
inline std::string realPath(Mount* m, const std::string& rel) {
    if (rel.empty()) return "sdmc:" + m->root;
    if (Real* r = realNode(m, lower(rel))) return "sdmc:" + m->root + "/" + r->rel;
    const std::string up = parentOf(rel);
    if (Real* r = up.empty() ? nullptr : realNode(m, lower(up))) return "sdmc:" + m->root + "/" + r->rel + "/" + baseOf(rel);
    return "sdmc:" + m->root + "/" + rel;
}

// ---- the SD card device, called directly ----
struct RawFile {
    const devoptab_t* o;
    std::vector<uint64_t> mem;
    struct _reent r {};
    bool opened = false;
    explicit RawFile(const devoptab_t* dev) : o(dev), mem(dev->structSize / 8 + 2) {}
    bool open(const std::string& p, int flags) {
        opened = o->open_r(&r, mem.data(), p.c_str(), flags, 0666) != -1;
        return opened;
    }
    bool write(const void* b, size_t n) {
        size_t done = 0;
        while (done < n) {
            const ssize_t w = o->write_r(&r, mem.data(), static_cast<const char*>(b) + done, n - done);
            if (w <= 0) return false;
            done += static_cast<size_t>(w);
        }
        return true;
    }
    bool close() {
        if (!opened) return true;
        opened = false;
        return o->close_r(&r, mem.data()) == 0;
    }
    ~RawFile() { close(); }
};

inline bool rawList(const devoptab_t* o, const std::string& dir, std::vector<std::pair<std::string, bool>>* out) {
    struct _reent r {};
    std::vector<uint64_t> mem(o->dirStateSize / 8 + 2);
    DIR_ITER it {};
    it.dirStruct = mem.data();
    if (!o->diropen_r(&r, &it, dir.c_str())) return false;
    char name[1024];
    struct stat st {};
    while (o->dirnext_r(&r, &it, name, &st) == 0) {
        if (!name[0] || !strcmp(name, ".") || !strcmp(name, "..")) continue;
        out->emplace_back(name, S_ISDIR(st.st_mode));
    }
    o->dirclose_r(&r, &it);
    return true;
}

inline void scanReal(const devoptab_t* o, Mount* m, const std::string& rel, int depth) {
    std::vector<std::pair<std::string, bool>> list;
    const bool ok = rawList(o, "sdmc:" + m->root + (rel.empty() ? "" : "/" + rel), &list);
    if (rel.empty()) m->rootReal = ok;
    for (const auto& [name, dir] : list) {
        const std::string p = rel.empty() ? name : rel + "/" + name;
        m->real[lower(p)] = Real {p, dir};
        if (dir && depth < 32) scanReal(o, m, p, depth + 1);
    }
}

inline void loadGone(Mount* m) {
    m->gone.clear();
    const devoptab_t* o = state().orig;
    RawFile f(o);
    if (!f.open("sdmc:" + m->root + "/" + kDeleted, O_RDONLY)) return;
    std::string text;
    char buf[4096];
    ssize_t n;
    while ((n = o->read_r(&f.r, f.mem.data(), buf, sizeof(buf))) > 0) text.append(buf, static_cast<size_t>(n));
    size_t at = 0;
    while (at < text.size()) {
        size_t end = text.find('\n', at);
        if (end == std::string::npos) end = text.size();
        if (end > at) m->gone.insert(text.substr(at, end - at));
        at = end + 1;
    }
}

inline bool makeRoot(Mount* m) {  // games/<Game>/ with the marker
    if (m->rootReal) return true;
    const devoptab_t* o = state().orig;
    struct _reent r {};
    o->mkdir_r(&r, ("sdmc:" + m->root).c_str(), 0777);
    RawFile f(o);
    if (!f.open("sdmc:" + m->root + "/" + kMarker, O_WRONLY | O_CREAT | O_TRUNC)) return false;
    if (!f.close()) return false;
    m->real[kMarker] = Real {kMarker, false};
    m->rootReal = true;
    return true;
}

inline bool addGone(Mount* m, const std::string& key) {
    if (m->gone.count(key)) return true;
    if (!makeRoot(m)) return false;
    RawFile f(state().orig);
    if (!f.open("sdmc:" + m->root + "/" + kDeleted, O_WRONLY | O_CREAT | O_APPEND)) return false;
    const std::string line = key + "\n";
    if (!f.write(line.data(), line.size()) || !f.close()) return false;
    m->gone.insert(key);
    m->real[kDeleted] = Real {kDeleted, false};
    return true;
}

// The folder a file is written to, made on the card when only the archive has it. 0 or an errno.
inline int makeParents(Mount* m, const std::string& rel) {
    if (!makeRoot(m)) return EIO;
    size_t at = 0;
    while ((at = rel.find('/', at)) != std::string::npos) {
        const std::string up = rel.substr(0, at++);
        const std::string key = lower(up);
        if (Real* r = realNode(m, key)) {
            if (!r->dir) return ENOTDIR;
            continue;
        }
        Node* n = zipNode(m, key);
        if (!n) return ENOENT;
        if (!n->dir) return ENOTDIR;
        const std::string p = realPath(m, up);
        struct _reent r {};
        if (state().orig->mkdir_r(&r, p.c_str(), 0777) != 0 && r._errno != EEXIST) return r._errno ? r._errno : EIO;
        m->real[key] = Real {p.substr(5 + m->root.size() + 1), true};
    }
    return 0;
}

inline bool dataStart(Mount* m, Node* n) {
    if (n->data >= 0) return true;
    unsigned char h[30];
    Part* p = m->parts[static_cast<size_t>(n->part)];
    if (!p->readAll(n->header, h, sizeof(h)) || memcmp(h, "PK\3\4", 4) != 0) return false;
    const uint64_t at = n->header + 30 + (h[26] | h[27] << 8) + (h[28] | h[29] << 8);
    if (at + n->size > p->size) return false;
    n->data = static_cast<int64_t>(at);
    return true;
}

// A file of the archive as a real one, before a game changes it. 0 or an errno.
inline int copyUp(Mount* m, const std::string& rel, Node* n) {
    if (!dataStart(m, n)) return EIO;
    if (int e = makeParents(m, rel)) return e;
    const std::string p = realPath(m, rel);
    RawFile f(state().orig);
    if (!f.open(p, O_WRONLY | O_CREAT | O_TRUNC)) return f.r._errno ? f.r._errno : EIO;
    std::vector<char> buf(256 * 1024);
    uint64_t done = 0;
    bool ok = true;
    while (ok && done < n->size) {
        const size_t want = static_cast<size_t>(n->size - done < buf.size() ? n->size - done : buf.size());
        ok = m->parts[static_cast<size_t>(n->part)]->readAll(static_cast<uint64_t>(n->data) + done, buf.data(), want) &&
             f.write(buf.data(), want);
        done += want;
    }
    if (!f.close()) ok = false;
    if (!ok) {
        struct _reent r {};
        state().orig->unlink_r(&r, p.c_str());
        return ENOSPC;
    }
    m->real[lower(rel)] = Real {p.substr(5 + m->root.size() + 1), false};
    return 0;
}

// ---- handles ----
struct FileHead {
    Part* part;       // null: a file on the card (its own handle follows)
    uint64_t base, size, pos;
    int64_t mtime;
    uint64_t ino;
};
struct DirItem {
    std::string name;
    bool dir;
    uint64_t size;
    int64_t mtime;
};
struct DirHead {
    std::vector<DirItem>* items;  // null: a folder on the card
    size_t at;
};
static_assert(sizeof(FileHead) <= kHead && sizeof(DirHead) <= kHead, "handle header too small");
inline FileHead* fileHead(void* fd) { return static_cast<FileHead*>(fd); }
inline DirHead* dirHead(DIR_ITER* d) { return static_cast<DirHead*>(d->dirStruct); }
inline void* below(void* h) { return static_cast<char*>(h) + kHead; }

inline void fillStat(struct stat* st, bool dir, uint64_t size, int64_t mtime, uint64_t ino) {
    memset(st, 0, sizeof(*st));
    st->st_mode = (dir ? S_IFDIR | 0777 : S_IFREG | 0666);
    st->st_nlink = 1;
    st->st_size = static_cast<off_t>(size);
    st->st_ino = static_cast<ino_t>(ino);
    st->st_mtime = st->st_atime = st->st_ctime = static_cast<time_t>(mtime);
}
inline int fail(struct _reent* r, int e) {
    r->_errno = e;
    return -1;
}

// The path the card's device gets: unchanged outside mounted games, except from a current folder it cannot know.
inline std::string outside(State& s, const char* path, const std::string& abs) {
    std::string rel;
    if (!strchr(path, ':') && path[0] != '/' && find(s, s.cwd, &rel)) return "sdmc:" + abs;
    return path;
}

// ---- the device ----
inline int d_open(struct _reent* r, void* fd, const char* path, int flags, int mode) {
    State& s = state();
    FileHead* h = fileHead(fd);
    memset(h, 0, kHead);
    std::unique_lock<std::mutex> l(s.mu);
    const std::string abs = absPath(s, path);
    std::string rel;
    Mount* m = find(s, abs, &rel);
    if (!m) {
        const std::string p = outside(s, path, abs);
        l.unlock();
        return s.orig->open_r(r, below(fd), p.c_str(), flags, mode);
    }
    const std::string key = lower(rel);
    Real* real = realNode(m, key);
    Node* zip = zipNode(m, key);
    if (rel.empty() || (real && real->dir) || (!real && zip && zip->dir)) return fail(r, EISDIR);
    const bool write = (flags & O_ACCMODE) != O_RDONLY || (flags & (O_CREAT | O_TRUNC | O_APPEND));
    if (!write) {
        if (real) {
            const std::string p = realPath(m, rel);
            l.unlock();
            return s.orig->open_r(r, below(fd), p.c_str(), flags, mode);
        }
        if (!zip) return fail(r, ENOENT);
        if (!dataStart(m, zip)) return fail(r, EIO);
        h->part = m->parts[static_cast<size_t>(zip->part)];
        h->part->ref();
        h->base = static_cast<uint64_t>(zip->data);
        h->size = zip->size;
        h->mtime = zip->mtime;
        h->ino = static_cast<uint64_t>(zip - m->nodes.data()) + 1;
        return 0;
    }
    if ((real || zip) && (flags & O_CREAT) && (flags & O_EXCL)) return fail(r, EEXIST);
    if (!real && !zip && !(flags & O_CREAT)) return fail(r, ENOENT);
    if (!real && zip && !(flags & O_TRUNC)) {
        if (int e = copyUp(m, rel, zip)) return fail(r, e);
    } else if (int e = makeParents(m, rel)) {
        return fail(r, e);
    }
    const std::string p = realPath(m, rel);
    if (!realNode(m, key)) flags |= O_CREAT;
    const int rc = s.orig->open_r(r, below(fd), p.c_str(), flags, mode);
    if (rc != -1) m->real[key] = Real {p.substr(5 + m->root.size() + 1), false};
    return rc;
}

inline int d_close(struct _reent* r, void* fd) {
    FileHead* h = fileHead(fd);
    if (!h->part) return state().orig->close_r(r, below(fd));
    h->part->unref();
    h->part = nullptr;
    return 0;
}
inline ssize_t d_write(struct _reent* r, void* fd, const char* p, size_t n) {
    if (fileHead(fd)->part) return fail(r, EBADF);
    return state().orig->write_r(r, below(fd), p, n);
}
inline ssize_t d_read(struct _reent* r, void* fd, char* p, size_t n) {
    FileHead* h = fileHead(fd);
    if (!h->part) return state().orig->read_r(r, below(fd), p, n);
    if (h->pos >= h->size || n == 0) return 0;
    if (n > h->size - h->pos) n = static_cast<size_t>(h->size - h->pos);
    const int64_t got = h->part->readSome(h->base + h->pos, p, n);
    if (got < 0) return fail(r, EIO);
    h->pos += static_cast<uint64_t>(got);
    return static_cast<ssize_t>(got);
}
inline off_t d_seek(struct _reent* r, void* fd, off_t off, int whence) {
    FileHead* h = fileHead(fd);
    if (!h->part) return state().orig->seek_r(r, below(fd), off, whence);
    int64_t base = 0;
    if (whence == SEEK_CUR) base = static_cast<int64_t>(h->pos);
    else if (whence == SEEK_END) base = static_cast<int64_t>(h->size);
    else if (whence != SEEK_SET) return fail(r, EINVAL);
    if (base + static_cast<int64_t>(off) < 0) return fail(r, EINVAL);
    h->pos = static_cast<uint64_t>(base + static_cast<int64_t>(off));
    return static_cast<off_t>(h->pos);
}
inline int d_fstat(struct _reent* r, void* fd, struct stat* st) {
    FileHead* h = fileHead(fd);
    if (!h->part) return state().orig->fstat_r(r, below(fd), st);
    fillStat(st, false, h->size, h->mtime, h->ino);
    return 0;
}
inline int d_ftruncate(struct _reent* r, void* fd, off_t n) {
    if (fileHead(fd)->part) return fail(r, EBADF);
    return state().orig->ftruncate_r(r, below(fd), n);
}
inline int d_fsync(struct _reent* r, void* fd) {
    if (fileHead(fd)->part) return 0;
    return state().orig->fsync_r(r, below(fd));
}
inline int d_fchmod(struct _reent* r, void* fd, mode_t mode) {
    if (fileHead(fd)->part) return 0;
    return state().orig->fchmod_r(r, below(fd), mode);
}
inline long d_fpathconf(struct _reent* r, void* fd, int name) {
    if (fileHead(fd)->part) return fail(r, EINVAL);
    return state().orig->fpathconf_r(r, below(fd), name);
}

template <typename OnCard>
inline int statWith(struct _reent* r, const char* path, struct stat* st, OnCard onCard) {
    State& s = state();
    std::unique_lock<std::mutex> l(s.mu);
    const std::string abs = absPath(s, path);
    std::string rel;
    Mount* m = find(s, abs, &rel);
    std::string p;
    if (!m) {
        p = outside(s, path, abs);
    } else {
        const std::string key = lower(rel);
        if ((rel.empty() && m->rootReal) || realNode(m, key)) {
            p = realPath(m, rel);
        } else {
            Node* n = zipNode(m, key);
            if (!n) return fail(r, ENOENT);
            fillStat(st, n->dir, n->size, n->mtime, static_cast<uint64_t>(n - m->nodes.data()) + 1);
            return 0;
        }
    }
    l.unlock();
    return onCard(p.c_str());
}
inline int d_stat(struct _reent* r, const char* path, struct stat* st) {
    return statWith(r, path, st, [&](const char* p) { return state().orig->stat_r(r, p, st); });
}
inline int d_lstat(struct _reent* r, const char* path, struct stat* st) {
    return statWith(r, path, st, [&](const char* p) { return state().orig->lstat_r(r, p, st); });
}

inline int d_chdir(struct _reent* r, const char* path) {
    State& s = state();
    std::lock_guard<std::mutex> l(s.mu);
    const std::string abs = absPath(s, path);
    std::string rel;
    Mount* m = find(s, abs, &rel);
    if (!m) {
        const int rc = s.orig->chdir_r(r, outside(s, path, abs).c_str());
        if (rc == 0) s.cwd = abs;
        return rc;
    }
    const std::string key = lower(rel);
    Real* real = realNode(m, key);
    Node* zip = zipNode(m, key);
    if (!rel.empty() && !real && !zip) return fail(r, ENOENT);
    if (!rel.empty() && !(real ? real->dir : zip->dir)) return fail(r, ENOTDIR);
    s.cwd = abs;
    return 0;
}

inline int d_unlink(struct _reent* r, const char* path) {
    State& s = state();
    std::lock_guard<std::mutex> l(s.mu);
    const std::string abs = absPath(s, path);
    std::string rel;
    Mount* m = find(s, abs, &rel);
    if (!m) return s.orig->unlink_r(r, outside(s, path, abs).c_str());
    const std::string key = lower(rel);
    Real* real = realNode(m, key);
    Node* zip = zipNode(m, key);
    if (!real && !zip) return fail(r, ENOENT);
    if (rel.empty() || (real ? real->dir : zip->dir)) return fail(r, EISDIR);
    if (zip && !addGone(m, key)) return fail(r, EIO);
    if (real) {
        if (s.orig->unlink_r(r, realPath(m, rel).c_str()) != 0) return -1;
        m->real.erase(key);
    }
    return 0;
}

inline std::vector<DirItem> listMerged(Mount* m, const std::string& key) {
    std::vector<DirItem> out;
    std::set<std::string> seen;
    const std::string pre = key.empty() ? "" : key + "/";
    for (auto it = m->real.lower_bound(pre); it != m->real.end() && it->first.compare(0, pre.size(), pre) == 0; ++it) {
        const std::string rest = it->first.substr(pre.size());
        if (rest.empty() || rest.find('/') != std::string::npos || (key.empty() && isOwnFile(rest))) continue;
        seen.insert(rest);
        out.push_back({baseOf(it->second.rel), it->second.dir, 0, -1});  // -1: size and date from the card
    }
    if (Node* n = zipNode(m, key)) {
        for (uint32_t k : n->kids) {
            const Node& c = m->nodes[k];
            const std::string low = lower(c.name);
            if (seen.count(low) || (!m->gone.empty() && m->gone.count(pre + low))) continue;
            out.push_back({c.name, c.dir, c.size, c.mtime});
        }
    }
    return out;
}

inline int d_rmdir(struct _reent* r, const char* path) {
    State& s = state();
    std::lock_guard<std::mutex> l(s.mu);
    const std::string abs = absPath(s, path);
    std::string rel;
    Mount* m = find(s, abs, &rel);
    if (!m) return s.orig->rmdir_r(r, outside(s, path, abs).c_str());
    const std::string key = lower(rel);
    Real* real = realNode(m, key);
    Node* zip = zipNode(m, key);
    if (rel.empty()) return fail(r, EBUSY);
    if (!real && !zip) return fail(r, ENOENT);
    if (!(real ? real->dir : zip->dir)) return fail(r, ENOTDIR);
    if (!listMerged(m, key).empty()) return fail(r, ENOTEMPTY);
    if (zip && !addGone(m, key)) return fail(r, EIO);
    if (real) {
        if (s.orig->rmdir_r(r, realPath(m, rel).c_str()) != 0) return -1;
        m->real.erase(key);
    }
    return 0;
}

inline int d_mkdir(struct _reent* r, const char* path, int mode) {
    State& s = state();
    std::lock_guard<std::mutex> l(s.mu);
    const std::string abs = absPath(s, path);
    std::string rel;
    Mount* m = find(s, abs, &rel);
    if (!m) return s.orig->mkdir_r(r, outside(s, path, abs).c_str(), mode);
    const std::string key = lower(rel);
    if (rel.empty() || realNode(m, key) || zipNode(m, key)) return fail(r, EEXIST);
    if (int e = makeParents(m, rel)) return fail(r, e);
    const std::string p = realPath(m, rel);
    const int rc = s.orig->mkdir_r(r, p.c_str(), mode);
    if (rc == 0) m->real[key] = Real {p.substr(5 + m->root.size() + 1), true};
    return rc;
}

inline int d_rename(struct _reent* r, const char* from, const char* to) {
    State& s = state();
    std::lock_guard<std::mutex> l(s.mu);
    const std::string a = absPath(s, from), b = absPath(s, to);
    std::string ra, rb;
    Mount* ma = find(s, a, &ra);
    Mount* mb = find(s, b, &rb);
    if (!ma && !mb) return s.orig->rename_r(r, outside(s, from, a).c_str(), outside(s, to, b).c_str());
    if ((ma && ra.empty()) || (mb && rb.empty())) return fail(r, EBUSY);
    const std::string ka = lower(ra), kb = lower(rb);
    bool dir = false;
    std::string src = "sdmc:" + a, dst = "sdmc:" + b;
    Node* za = nullptr;
    if (ma) {
        Real* real = realNode(ma, ka);
        za = zipNode(ma, ka);
        if (!real && !za) return fail(r, ENOENT);
        dir = real ? real->dir : za->dir;
        if (dir && za) return fail(r, EACCES);  // a folder of the archive
        if (!real) {
            if (int e = copyUp(ma, ra, za)) return fail(r, e);
        }
        src = realPath(ma, ra);
    } else {
        struct _reent q {};
        struct stat st {};
        dir = s.orig->stat_r(&q, src.c_str(), &st) == 0 && S_ISDIR(st.st_mode);
    }
    if (mb) {
        Node* zb = zipNode(mb, kb);
        if (zb && zb->dir) return fail(r, EEXIST);
        if (int e = makeParents(mb, rb)) return fail(r, e);
        dst = realPath(mb, rb);
    }
    if (s.orig->rename_r(r, src.c_str(), dst.c_str()) != 0) return -1;
    if (za) addGone(ma, ka);
    if (ma) {
        for (auto it = ma->real.lower_bound(ka); it != ma->real.end() && it->first.compare(0, ka.size(), ka) == 0;) {
            const bool hit = it->first.size() == ka.size() || it->first[ka.size()] == '/';
            it = hit ? ma->real.erase(it) : std::next(it);
        }
    }
    if (mb) {
        const std::string rel = dst.substr(5 + mb->root.size() + 1);
        mb->real[kb] = Real {rel, dir};
        if (dir) scanReal(s.orig, mb, rel, 0);
    }
    return 0;
}

inline int d_chmod(struct _reent* r, const char* path, mode_t mode) {
    State& s = state();
    std::lock_guard<std::mutex> l(s.mu);
    const std::string abs = absPath(s, path);
    std::string rel;
    if (Mount* m = find(s, abs, &rel)) {
        const std::string key = lower(rel);
        if (!realNode(m, key)) return rel.empty() || zipNode(m, key) ? 0 : fail(r, ENOENT);
        return s.orig->chmod_r(r, realPath(m, rel).c_str(), mode);
    }
    return s.orig->chmod_r(r, outside(s, path, abs).c_str(), mode);
}
inline int d_utimes(struct _reent* r, const char* path, const struct timeval t[2]) {
    State& s = state();
    std::lock_guard<std::mutex> l(s.mu);
    const std::string abs = absPath(s, path);
    std::string rel;
    if (Mount* m = find(s, abs, &rel)) {
        const std::string key = lower(rel);
        if (!realNode(m, key)) return rel.empty() || zipNode(m, key) ? 0 : fail(r, ENOENT);
        return s.orig->utimes_r(r, realPath(m, rel).c_str(), t);
    }
    return s.orig->utimes_r(r, outside(s, path, abs).c_str(), t);
}
inline int d_statvfs(struct _reent* r, const char*, struct statvfs* b) { return state().orig->statvfs_r(r, "sdmc:/", b); }

inline DIR_ITER* d_diropen(struct _reent* r, DIR_ITER* d, const char* path) {
    State& s = state();
    DirHead* h = dirHead(d);
    memset(static_cast<void*>(h), 0, kHead);
    std::unique_lock<std::mutex> l(s.mu);
    const std::string abs = absPath(s, path);
    std::string rel;
    Mount* m = find(s, abs, &rel);
    if (!m) {
        const std::string p = outside(s, path, abs);
        l.unlock();
        DIR_ITER o = *d;
        o.dirStruct = below(h);
        return s.orig->diropen_r(r, &o, p.c_str()) ? d : nullptr;
    }
    const std::string key = lower(rel);
    Real* real = realNode(m, key);
    Node* zip = zipNode(m, key);
    if (!real && !zip) {
        r->_errno = ENOENT;
        return nullptr;
    }
    if (!(real ? real->dir : zip->dir)) {
        r->_errno = ENOTDIR;
        return nullptr;
    }
    h->items = new std::vector<DirItem>(listMerged(m, key));
    for (DirItem& i : *h->items) {
        if (i.mtime != -1) continue;
        struct _reent q {};
        struct stat st {};
        i.mtime = 0;
        if (s.orig->stat_r(&q, realPath(m, rel.empty() ? i.name : rel + "/" + i.name).c_str(), &st) == 0) {
            i.size = static_cast<uint64_t>(st.st_size);
            i.mtime = static_cast<int64_t>(st.st_mtime);
        }
    }
    return d;
}
inline int d_dirreset(struct _reent* r, DIR_ITER* d) {
    DirHead* h = dirHead(d);
    if (h->items) {
        h->at = 0;
        return 0;
    }
    DIR_ITER o = *d;
    o.dirStruct = below(h);
    return state().orig->dirreset_r(r, &o);
}
inline int d_dirnext(struct _reent* r, DIR_ITER* d, char* name, struct stat* st) {
    DirHead* h = dirHead(d);
    if (h->items) {
        if (h->at >= h->items->size()) return fail(r, ENOENT);
        const DirItem& i = (*h->items)[h->at++];
        const size_t n = i.name.size() < 255 ? i.name.size() : 255;
        memcpy(name, i.name.data(), n);
        name[n] = 0;
        if (st) fillStat(st, i.dir, i.size, i.mtime, h->at);
        return 0;
    }
    DIR_ITER o = *d;
    o.dirStruct = below(h);
    return state().orig->dirnext_r(r, &o, name, st);
}
inline int d_dirclose(struct _reent* r, DIR_ITER* d) {
    DirHead* h = dirHead(d);
    if (h->items) {
        delete h->items;
        h->items = nullptr;
        return 0;
    }
    DIR_ITER o = *d;
    o.dirStruct = below(h);
    return state().orig->dirclose_r(r, &o);
}

// In front of the SD card device. Only while no file or folder of it is open: handles made before have another layout.
inline bool install() {
    State& s = state();
    std::lock_guard<std::mutex> l(s.mu);
    if (s.orig) return true;
    const int idx = FindDevice("sdmc:");
    if (idx < 0 || !devoptab_list[idx]) return false;
    char cwd[1024];
    if (getcwd(cwd, sizeof(cwd)) && strncmp(cwd, "sdmc:/", 6) == 0) s.cwd = absPath(s, cwd);
    const devoptab_t* o = devoptab_list[idx];
    devoptab_t& d = s.dev;
    d = *o;
    d.structSize = o->structSize + kHead;
    d.dirStateSize = o->dirStateSize + kHead;
    d.open_r = d_open;
    d.close_r = d_close;
    d.write_r = d_write;
    d.read_r = d_read;
    d.seek_r = d_seek;
    d.fstat_r = d_fstat;
    d.stat_r = d_stat;
    d.unlink_r = d_unlink;
    d.chdir_r = d_chdir;
    d.rename_r = d_rename;
    d.mkdir_r = d_mkdir;
    d.diropen_r = d_diropen;
    d.dirreset_r = d_dirreset;
    d.dirnext_r = d_dirnext;
    d.dirclose_r = d_dirclose;
    if (o->statvfs_r) d.statvfs_r = d_statvfs;
    if (o->ftruncate_r) d.ftruncate_r = d_ftruncate;
    if (o->fsync_r) d.fsync_r = d_fsync;
    if (o->chmod_r) d.chmod_r = d_chmod;
    if (o->fchmod_r) d.fchmod_r = d_fchmod;
    if (o->rmdir_r) d.rmdir_r = d_rmdir;
    if (o->lstat_r) d.lstat_r = d_lstat;
    if (o->utimes_r) d.utimes_r = d_utimes;
    if (o->fpathconf_r) d.fpathconf_r = d_fpathconf;
    s.orig = o;
    devoptab_list[idx] = &d;
    return true;
}

// ---- reading an archive ----
inline uint32_t le16(const unsigned char* p) { return p[0] | static_cast<uint32_t>(p[1]) << 8; }
inline uint32_t le32(const unsigned char* p) { return le16(p) | le16(p + 2) << 16; }
inline uint64_t le64(const unsigned char* p) { return le32(p) | static_cast<uint64_t>(le32(p + 4)) << 32; }

inline uint32_t folderNode(Mount* m, const std::string& rel) {
    if (rel.empty()) return 0;
    const std::string key = lower(rel);
    auto it = m->index.find(key);
    if (it != m->index.end()) return it->second;
    const uint32_t up = folderNode(m, parentOf(rel));
    const uint32_t id = static_cast<uint32_t>(m->nodes.size());
    Node n;
    n.name = baseOf(rel);
    n.dir = true;
    n.mtime = m->nodes[0].mtime;
    m->nodes.push_back(std::move(n));
    m->nodes[up].kids.push_back(id);
    m->index.emplace(key, id);
    return id;
}

// "Game/www/a.png" -> "www/a.png"; the same rules as when it is unpacked
inline bool relOf(const std::string& entry, std::string* rel) {
    const size_t sl = entry.find('/');
    if (sl == std::string::npos) return false;
    *rel = entry.substr(sl + 1);
    if (rel->empty() || (*rel)[0] == '/' || rel->find_first_of("\\:") != std::string::npos) return false;
    if (rel->find('\n') != std::string::npos || rel->find('\0') != std::string::npos) return false;
    size_t at = 0;
    while (at <= rel->size()) {
        size_t end = rel->find('/', at);
        if (end == std::string::npos) end = rel->size();
        const std::string p = rel->substr(at, end - at);
        if (p == "." || p == ".." || (p.empty() && end != rel->size())) return false;
        at = end + 1;
    }
    return true;
}

inline bool readPart(Mount* m, int partNo, std::string* err) {
    Part* p = m->parts[static_cast<size_t>(partNo)];
    const size_t tailLen = static_cast<size_t>(p->size < 65557 + 20 ? p->size : 65557 + 20);
    std::vector<unsigned char> tail(tailLen);
    if (tailLen < 22 || !p->readAll(p->size - tailLen, tail.data(), tailLen)) return *err = "not a zip file", false;
    size_t e = tailLen - 22;
    while (memcmp(&tail[e], "PK\5\6", 4) != 0) {
        if (e == 0) return *err = "not a complete zip file (copy it again)", false;
        e--;
    }
    uint64_t count = le16(&tail[e + 10]), dirSize = le32(&tail[e + 12]), dirAt = le32(&tail[e + 16]);
    if (e >= 20 && memcmp(&tail[e - 20], "PK\6\7", 4) == 0) {
        unsigned char z[56];
        if (!p->readAll(le64(&tail[e - 12]), z, sizeof(z)) || memcmp(z, "PK\6\6", 4) != 0) return *err = "damaged zip file", false;
        count = le64(z + 32);
        dirSize = le64(z + 40);
        dirAt = le64(z + 48);
    }
    if (dirAt > p->size || dirSize > p->size - dirAt || dirSize > (256u << 20)) return *err = "damaged zip file", false;
    std::vector<unsigned char> cd(static_cast<size_t>(dirSize));
    if (dirSize && !p->readAll(dirAt, cd.data(), cd.size())) return *err = "cannot be read", false;
    size_t at = 0;
    for (uint64_t i = 0; i < count; i++) {
        if (at + 46 > cd.size() || memcmp(&cd[at], "PK\1\2", 4) != 0) return *err = "damaged zip file", false;
        const unsigned char* c = &cd[at];
        const size_t nameLen = le16(c + 28), extraLen = le16(c + 30), noteLen = le16(c + 32);
        if (at + 46 + nameLen + extraLen + noteLen > cd.size()) return *err = "damaged zip file", false;
        at += 46 + nameLen + extraLen + noteLen;
        std::string rel;
        if (!relOf(std::string(reinterpret_cast<const char*>(c + 46), nameLen), &rel)) continue;
        struct tm t {};
        const uint32_t dt = le32(c + 12);
        t.tm_year = static_cast<int>(dt >> 25) + 80;
        t.tm_mon = static_cast<int>(dt >> 21 & 15) - 1;
        t.tm_mday = static_cast<int>(dt >> 16 & 31);
        t.tm_hour = static_cast<int>(dt >> 11 & 31);
        t.tm_min = static_cast<int>(dt >> 5 & 63);
        t.tm_sec = static_cast<int>(dt & 31) * 2;
        t.tm_isdst = -1;
        const int64_t mtime = static_cast<int64_t>(mktime(&t));
        if (rel.back() == '/') {
            rel.pop_back();
            m->nodes[folderNode(m, rel)].mtime = mtime;
            continue;
        }
        uint64_t packed = le32(c + 20), size = le32(c + 24), header = le32(c + 42);
        const unsigned char* x = c + 46 + nameLen;
        for (size_t o = 0; o + 4 <= extraLen;) {
            const size_t id = le16(x + o), len = le16(x + o + 2);
            if (o + 4 + len > extraLen) break;
            if (id == 1) {
                size_t q = o + 4;
                const size_t end = q + len;
                if (size == 0xffffffffu && q + 8 <= end) size = le64(x + q), q += 8;
                if (packed == 0xffffffffu && q + 8 <= end) packed = le64(x + q), q += 8;
                if (header == 0xffffffffu && q + 8 <= end) header = le64(x + q);
            }
            o += 4 + len;
        }
        if (le16(c + 10) != 0 || packed != size) return *err = "compressed: it has to be unpacked", false;
        if (le16(c + 8) & 1) return *err = "encrypted", false;
        if (header > p->size || size > p->size) return *err = "damaged zip file", false;
        const std::string key = lower(rel);
        auto it = m->index.find(key);
        uint32_t id;
        if (it != m->index.end()) {
            id = it->second;
            if (m->nodes[id].dir) continue;
        } else {
            const uint32_t up = folderNode(m, parentOf(rel));
            id = static_cast<uint32_t>(m->nodes.size());
            m->nodes.emplace_back();
            m->nodes[up].kids.push_back(id);
            m->index.emplace(key, id);
            m->files++;
        }
        Node& n = m->nodes[id];
        n.name = baseOf(rel);
        n.part = partNo;
        n.header = header;
        n.size = size;
        n.data = -1;
        n.mtime = mtime;
    }
    return true;
}

// The archives of a game folder, from their names: <dir>.sw2zip, or <dir>.part1.sw2zip, .part2 ...
inline std::vector<std::string> partsOf(const std::string& dir) {
    std::vector<std::string> out;
    const int idx = FindDevice("sdmc:");
    if (idx < 0) return out;
    auto isFile = [&](const std::string& p) {
        struct _reent r {};
        struct stat st {};
        return devoptab_list[idx]->stat_r(&r, p.c_str(), &st) == 0 && S_ISREG(st.st_mode);
    };
    if (isFile(dir + ".sw2zip")) out.push_back(dir + ".sw2zip");
    for (int i = 1; out.empty() || i > 1; i++) {
        const std::string p = dir + ".part" + std::to_string(i) + ".sw2zip";
        if (!isFile(p)) break;
        out.push_back(p);
    }
    return out;
}

// A real folder that is a normal, unpacked game (no marker): an archive beside it is not used.
inline bool isUnpacked(const std::string& dir) {
    State& s = state();
    std::vector<std::pair<std::string, bool>> list;
    const int idx = FindDevice("sdmc:");
    const devoptab_t* o = s.orig ? s.orig : idx < 0 ? nullptr : devoptab_list[idx];
    if (!o || !rawList(o, dir, &list)) return false;
    for (const auto& [name, isDir] : list) if (name == kMarker) return false;
    return true;
}

inline void unmount(const std::string& dir) {
    State& s = state();
    std::lock_guard<std::mutex> l(s.mu);
    const std::string key = lower(absPath(s, dir.c_str()));
    for (size_t i = 0; i < s.mounts.size(); i++) {
        if (s.mounts[i]->rootKey != key) continue;
        delete s.mounts[i];
        s.mounts.erase(s.mounts.begin() + static_cast<long>(i));
        return;
    }
}

// dir: "sdmc:/.../games/<Game>". Mounting it again only looks at the real folder again, unless the archive changed.
inline bool mount(const std::string& dir, const std::vector<std::string>& parts, std::string* err) {
    std::string dummy;
    if (!err) err = &dummy;
    if (parts.empty()) return *err = "no archive", false;
    if (!install()) return *err = "no SD card device", false;
    State& s = state();
    Mount* m = new Mount();
    m->root = absPath(s, dir.c_str());
    m->rootKey = lower(m->root);
    m->partPaths = parts;
    for (const std::string& p : parts) {
        Part* part = new Part();
        m->parts.push_back(part);
        if (!part->open(p)) return *err = p.substr(p.rfind('/') + 1) + " cannot be opened", delete m, false;
        m->partSizes.push_back(part->size);
    }
    {
        std::lock_guard<std::mutex> l(s.mu);
        for (Mount* old : s.mounts) {
            if (old->rootKey != m->rootKey || old->partPaths != m->partPaths || old->partSizes != m->partSizes) continue;
            old->real.clear();
            scanReal(s.orig, old, "", 0);
            loadGone(old);
            delete m;
            return true;
        }
    }
    m->nodes.emplace_back();
    m->nodes[0].dir = true;
    m->index.emplace("", 0);
    for (size_t i = 0; i < parts.size(); i++) {
        std::string why;
        if (!readPart(m, static_cast<int>(i), &why)) {
            *err = parts[i].substr(parts[i].rfind('/') + 1) + ": " + why;
            delete m;
            return false;
        }
    }
    unmount(dir);
    std::lock_guard<std::mutex> l(s.mu);
    scanReal(s.orig, m, "", 0);
    loadGone(m);
    s.mounts.push_back(m);
    return true;
}

// At the very end of a program. The homebrew loader's process goes on after it: an archive left open would stay
// locked (it could not be deleted) until the console restarts. Real files keep working.
inline void closeArchives() {
    State& s = state();
    std::lock_guard<std::mutex> l(s.mu);
    for (Mount* m : s.mounts) for (Part* p : m->parts) p->close();
}

// What the game changed, for the launcher when it unpacks the archive after all.
inline std::vector<std::string> deletedIn(const std::string& dir) {
    State& s = state();
    std::lock_guard<std::mutex> l(s.mu);
    std::string rel;
    Mount* m = find(s, absPath(s, dir.c_str()), &rel);
    return m ? std::vector<std::string>(m->gone.begin(), m->gone.end()) : std::vector<std::string>();
}

inline bool makeFolder(const std::string& dir) {
    State& s = state();
    std::lock_guard<std::mutex> l(s.mu);
    std::string rel;
    Mount* m = find(s, absPath(s, dir.c_str()), &rel);
    return m && makeRoot(m);
}

// One line for the engine's log ("" when the game is a normal folder)
inline std::string& statusLine() {
    static std::string* s = new std::string();
    return *s;
}

// The game folder among the program's arguments: it, or a folder above it, has an archive beside it.
inline void mountFromArgs(int argc, char** argv) {
    for (int i = 1; i < argc; i++) {
        std::string dir = argv[i] ? argv[i] : "";
        while (!dir.empty() && dir.back() == '/') dir.pop_back();
        for (; dir.size() > 6 && dir.compare(0, 6, "sdmc:/") == 0 && dir.rfind('/') > 5; dir = dir.substr(0, dir.rfind('/'))) {
            const std::vector<std::string> parts = partsOf(dir);
            if (parts.empty() || isUnpacked(dir)) continue;
            std::string err;
            const bool ok = mount(dir, parts, &err);
            char buf[400];
            if (ok) {
                Mount* m = state().mounts.back();
                snprintf(buf, sizeof(buf), "[zip] playing from %s (%zu part(s), %zu files, %zu own files in the game folder)",
                         parts[0].substr(parts[0].rfind('/') + 1).c_str(), parts.size(), m->files, m->real.size());
            } else {
                snprintf(buf, sizeof(buf), "[zip] cannot play from the archive: %s", err.c_str());
            }
            statusLine() = buf;
            return;
        }
    }
}

}  // namespace sw2zip

// For code that lists folders with fsDirRead: 1 = the folder is in a mounted game, use opendir / readdir instead.
extern "C" int sw2zip_covers(const char* path) {
    sw2zip::State& s = sw2zip::state();
    std::lock_guard<std::mutex> l(s.mu);
    std::string rel;
    return !s.mounts.empty() && sw2zip::find(s, sw2zip::absPath(s, path), &rel) ? 1 : 0;
}
extern "C" const char* sw2zip_status(void) { return sw2zip::statusLine().c_str(); }

#ifdef SW2ZIP_AUTOMOUNT
extern "C" int __system_argc;
extern "C" char** __system_argv;
__attribute__((constructor(200))) static void sw2zipAutoMount() {
    sw2zip::mountFromArgs(__system_argc, __system_argv);
    if (*sw2zip_status()) atexit(sw2zip::closeArchives);  // registered first: runs last
}
#endif
