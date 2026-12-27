// Test of shared/sw2_zipfs.h on Linux: the SD card is a folder. Run by scripts/test-zipfs.sh.
//   zipfs_test <card folder> <original game folder>   (its archives are in <card>/games/, named Game / Split)
#define SW2ZIP_HOST
#include "../sw2_zipfs.h"

#include <algorithm>
#include <dirent.h>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <iterator>
#include <thread>

namespace fs = std::filesystem;
static std::string g_card, g_hostCwd = "/";
static std::atomic<int> g_cardOpens{0};

std::string hostPath(const char* path) {
    const char* c = strchr(path, ':');
    const std::string p = c ? c + 1 : path;
    return g_card + (p[0] == '/' ? p : g_hostCwd + "/" + p);
}

// ---- the SD card device ----
struct HF { int fd; char pad[60]; };
struct HD { DIR* d; };
static int fdOf(void* f) { return static_cast<HF*>(f)->fd; }
static DIR*& dirOf(DIR_ITER* d) { return static_cast<HD*>(d->dirStruct)->d; }
template <typename T> static T rc(_reent* r, T v) {
    if (v == -1) r->_errno = errno;
    return v;
}
static int h_open(_reent* r, void* f, const char* p, int fl, int m) {
    g_cardOpens++;
    static_cast<HF*>(f)->fd = open(hostPath(p).c_str(), fl, m);
    return rc(r, fdOf(f)) == -1 ? -1 : 0;
}
static int h_close(_reent* r, void* f) { return rc(r, close(fdOf(f))); }
static ssize_t h_write(_reent* r, void* f, const char* b, size_t n) { return rc(r, write(fdOf(f), b, n)); }
static ssize_t h_read(_reent* r, void* f, char* b, size_t n) { return rc(r, read(fdOf(f), b, n)); }
static off_t h_seek(_reent* r, void* f, off_t o, int w) { return rc(r, lseek(fdOf(f), o, w)); }
static int h_fstat(_reent* r, void* f, struct stat* s) { return rc(r, fstat(fdOf(f), s)); }
static int h_stat(_reent* r, const char* p, struct stat* s) { return rc(r, stat(hostPath(p).c_str(), s)); }
static int h_unlink(_reent* r, const char* p) { return rc(r, unlink(hostPath(p).c_str())); }
static int h_rmdir(_reent* r, const char* p) { return rc(r, rmdir(hostPath(p).c_str())); }
static int h_mkdir(_reent* r, const char* p, int m) { return rc(r, mkdir(hostPath(p).c_str(), static_cast<mode_t>(m))); }
static int h_ftruncate(_reent* r, void* f, off_t n) { return rc(r, ftruncate(fdOf(f), n)); }
static int h_chdir(_reent* r, const char* p) {
    struct stat s;
    if (rc(r, stat(hostPath(p).c_str(), &s)) == -1) return -1;
    const char* c = strchr(p, ':');
    g_hostCwd = c ? c + 1 : p;
    return 0;
}
static int h_rename(_reent* r, const char* a, const char* b) {  // like the Switch: never replaces a file
    struct stat s;
    if (stat(hostPath(b).c_str(), &s) == 0) {
        r->_errno = EEXIST;
        return -1;
    }
    return rc(r, rename(hostPath(a).c_str(), hostPath(b).c_str()));
}
static DIR_ITER* h_diropen(_reent* r, DIR_ITER* d, const char* p) {
    dirOf(d) = opendir(hostPath(p).c_str());
    if (!dirOf(d)) r->_errno = errno;
    return dirOf(d) ? d : nullptr;
}
static int h_dirreset(_reent*, DIR_ITER* d) {
    rewinddir(dirOf(d));
    return 0;
}
static int h_dirnext(_reent* r, DIR_ITER* d, char* n, struct stat* s) {
    while (dirent* e = readdir(dirOf(d))) {
        if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
        strcpy(n, e->d_name);
        memset(s, 0, sizeof(*s));
        s->st_mode = e->d_type == DT_DIR ? S_IFDIR : S_IFREG;
        return 0;
    }
    r->_errno = ENOENT;
    return -1;
}
static int h_dirclose(_reent*, DIR_ITER* d) { return closedir(dirOf(d)); }

static devoptab_t g_dev {};
const devoptab_t* devoptab_list[35] = {};
int FindDevice(const char* n) {
    for (int i = 0; i < 35; i++) {
        if (devoptab_list[i] && !strncmp(n, devoptab_list[i]->name, strlen(devoptab_list[i]->name))) return i;
    }
    return -1;
}

// ---- what newlib does with a path ----
static const devoptab_t* D() { return devoptab_list[3]; }
static _reent R {};
struct F {
    std::vector<uint64_t> m;
    bool ok;
    _reent r {};
    explicit F(const std::string& p, int fl = O_RDONLY) : m(D()->structSize / 8 + 1, 0xCCCCCCCCCCCCCCCCull) {
        ok = D()->open_r(&r, m.data(), p.c_str(), fl, 0666) != -1;
        if (!ok) R._errno = r._errno;
    }
    ~F() { if (ok) D()->close_r(&r, m.data()); }
    std::string all(size_t step = 65536) {
        std::string o;
        std::vector<char> b(step);
        ssize_t n;
        while ((n = D()->read_r(&r, m.data(), b.data(), step)) > 0) o.append(b.data(), static_cast<size_t>(n));
        return n < 0 ? "<error>" : o;
    }
    ssize_t write(const std::string& s) { return D()->write_r(&r, m.data(), s.data(), s.size()); }
    off_t seek(off_t o, int w) { return D()->seek_r(&r, m.data(), o, w); }
};
static std::string rd(const std::string& p) {
    F f(p);
    return f.ok ? f.all() : "<none>";
}
static bool wr(const std::string& p, const std::string& s, int fl = O_WRONLY | O_CREAT | O_TRUNC) {
    F f(p, fl);
    return f.ok && f.write(s) == static_cast<ssize_t>(s.size());
}
static int st(const std::string& p, struct stat* s) { return D()->stat_r(&R, p.c_str(), s); }
static bool has(const std::string& p) {
    struct stat s;
    return st(p, &s) == 0;
}
static int rm(const std::string& p) { return D()->unlink_r(&R, p.c_str()); }
static int mv(const std::string& a, const std::string& b) { return D()->rename_r(&R, a.c_str(), b.c_str()); }
static int cd(const std::string& p) { return D()->chdir_r(&R, p.c_str()); }
static std::vector<std::string> ls(const std::string& p) {
    std::vector<uint64_t> m(D()->dirStateSize / 8 + 1);
    DIR_ITER d {};
    d.dirStruct = m.data();
    std::vector<std::string> o;
    _reent r {};
    if (!D()->diropen_r(&r, &d, p.c_str())) return {"<none>"};
    char n[1024];
    struct stat s;
    while (D()->dirnext_r(&r, &d, n, &s) == 0) o.push_back(std::string(n) + (S_ISDIR(s.st_mode) ? "/" : ""));
    D()->dirclose_r(&r, &d);
    std::sort(o.begin(), o.end());
    return o;
}
static std::string slurp(const fs::path& p) {
    std::ifstream f(p, std::ios::binary);
    return {std::istreambuf_iterator<char>(f), {}};
}
static void start(std::vector<const char*> a) { sw2zip::mountFromArgs(static_cast<int>(a.size()), const_cast<char**>(a.data())); }

using L = std::vector<std::string>;
static int g_checks = 0;
#define CHECK(...) do { g_checks++; if (!(__VA_ARGS__)) { \
    std::cerr << "FAILED line " << __LINE__ << ": " #__VA_ARGS__ " (errno " << R._errno << ")\n"; return 1; } } while (0)

int main(int argc, char** argv) {
    if (argc < 3) return 2;
    g_card = argv[1];
    const fs::path src = argv[2];
    g_dev.name = "sdmc";
    g_dev.structSize = sizeof(HF);
    g_dev.dirStateSize = sizeof(HD);
    g_dev.open_r = h_open; g_dev.close_r = h_close; g_dev.write_r = h_write; g_dev.read_r = h_read;
    g_dev.seek_r = h_seek; g_dev.fstat_r = h_fstat; g_dev.stat_r = h_stat; g_dev.lstat_r = h_stat;
    g_dev.unlink_r = h_unlink; g_dev.chdir_r = h_chdir; g_dev.rename_r = h_rename; g_dev.mkdir_r = h_mkdir;
    g_dev.rmdir_r = h_rmdir; g_dev.ftruncate_r = h_ftruncate;
    g_dev.diropen_r = h_diropen; g_dev.dirreset_r = h_dirreset; g_dev.dirnext_r = h_dirnext; g_dev.dirclose_r = h_dirclose;
    devoptab_list[3] = &g_dev;
    const std::string G = "sdmc:/games/Game", S = "sdmc:/games/Split";
    std::string err;

    // a normal game, and a normal folder beside an archive of the same name: nothing is replaced
    start({"engine", "sdmc:/games/Plain", "sdmc:/x.nro"});
    start({"engine", "sdmc:/games/Both"});
    CHECK(devoptab_list[3] == &g_dev && !*sw2zip_status());
    // the engine gets a folder inside the game
    start({"engine", "engine", "sdmc:/games/Game/www", "sdmc:/x.nro"});
    std::cout << sw2zip_status() << "\n";
    CHECK(devoptab_list[3] != &g_dev && strstr(sw2zip_status(), "playing from Game.sw2zip"));
    CHECK(sw2zip::partsOf(S).size() == 2 && sw2zip::mount(S, sw2zip::partsOf(S), &err));
    CHECK(!sw2zip::mount("sdmc:/games/Deflated", sw2zip::partsOf("sdmc:/games/Deflated"), &err));
    std::cout << "refused: " << err << "\n";
    CHECK(err.find("compressed") != std::string::npos);
    CHECK(!sw2zip::mount("sdmc:/games/Cut", sw2zip::partsOf("sdmc:/games/Cut"), &err));
    std::cout << "refused: " << err << "\n";
    CHECK(sw2zip_covers("sdmc:/games/game/WWW") == 1 && sw2zip_covers("sdmc:/games/Game2") == 0 && sw2zip_covers("sdmc:/games") == 0);

    // every file and folder like the original, one archive and two parts; the game folder does not exist yet
    CHECK(!fs::exists(g_card + "/games/Game"));
    size_t files = 0;
    for (const std::string& root : {G, S}) {
        for (const auto& e : fs::recursive_directory_iterator(src)) {
            const std::string p = root + "/" + fs::relative(e.path(), src).generic_string();
            struct stat s {};
            CHECK(st(p, &s) == 0);
            if (e.is_directory()) {
                CHECK(S_ISDIR(s.st_mode));
                L want;
                for (const auto& c : fs::directory_iterator(e.path())) want.push_back(c.path().filename().string() + (c.is_directory() ? "/" : ""));
                std::sort(want.begin(), want.end());
                CHECK(ls(p + "/") == want);
            } else {
                CHECK(S_ISREG(s.st_mode) && static_cast<uintmax_t>(s.st_size) == e.file_size() && s.st_mtime > 946684800);
                CHECK(rd(p) == slurp(e.path()));
                files++;
            }
        }
    }
    CHECK(files > 20);
    // a missing file is answered without asking the card
    const int before = g_cardOpens;
    CHECK(rd(G + "/www/data/nothing.json") == "<none>" && R._errno == ENOENT && g_cardOpens == before);
    const std::string m1 = slurp(src / "www/data/Map001.json");
    CHECK(rd("sdmc:/GAMES/game/WWW/Data/MAP001.JSON") == m1);
    CHECK(rd(G + "//www/./js/../data/Map001.json") == m1);
    const std::string big = slurp(src / "www/img/big.bin");
    {
        F f(G + "/www/img/big.bin");
        CHECK(f.ok && f.seek(-10, SEEK_END) == static_cast<off_t>(big.size()) - 10 && f.all(3) == big.substr(big.size() - 10));
        CHECK(f.seek(1000, SEEK_SET) == 1000 && f.seek(5, SEEK_CUR) == 1005 && f.all() == big.substr(1005));
        CHECK(f.seek(-1, SEEK_SET) == -1 && f.write("x") == -1);
    }
    // the current folder, also one that is only in the archive
    CHECK(cd(G + "/www") == 0 && rd("data/Map001.json") == m1);
    CHECK(cd("nope") == -1 && cd("data") == 0 && rd("../data/Map001.json") == m1);
    CHECK(cd("sdmc:/") == 0 && rd("note.txt") == "outside");
    // saving: into the real folder, folders made as needed
    CHECK(wr(G + "/www/save/file1.rpgsave", "SAVE1") && rd(G + "/www/save/file1.rpgsave") == "SAVE1");
    CHECK(slurp(g_card + "/games/Game/www/save/file1.rpgsave") == "SAVE1" && fs::exists(g_card + "/games/Game/.sw2zip"));
    CHECK(ls(G) == L{"Game.ini", "empty/", "www/"});  // the marker is not shown
    CHECK(!wr(G + "/nodir/x", "1") && R._errno == ENOENT);
    CHECK(D()->mkdir_r(&R, (G + "/www").c_str(), 0777) == -1 && R._errno == EEXIST);
    CHECK(D()->mkdir_r(&R, (G + "/new").c_str(), 0777) == 0 && wr(G + "/new/a.txt", "a") && ls(G + "/new") == L{"a.txt"});
    // changing a file of the archive: rewrite, append, in place
    CHECK(wr(G + "/Game.ini", "changed") && rd(G + "/game.INI") == "changed");
    CHECK(wr(G + "/www/data/Map001.json", "++", O_WRONLY | O_APPEND) && rd(G + "/www/data/Map001.json") == m1 + "++");
    {
        F f(G + "/www/data/Map002.json", O_RDWR);
        CHECK(f.ok && f.seek(2, SEEK_SET) == 2 && f.write("ZZ") == 2);
    }
    CHECK(rd(G + "/www/data/Map002.json") == slurp(src / "www/data/Map002.json").replace(2, 2, "ZZ"));
    CHECK(!F(G + "/www/data/System.json", O_WRONLY | O_CREAT | O_EXCL).ok && R._errno == EEXIST);
    // the usual safe save: write a new file, remove the old one, rename
    const std::string gl = G + "/www/save/global.rpgsave";
    CHECK(wr(gl + ".tmp", "NEW") && rm(gl) == 0 && !has(gl) && mv(gl + ".tmp", gl) == 0);
    CHECK(rd(gl) == "NEW" && !has(gl + ".tmp"));
    CHECK(ls(G + "/www/save") == L{"file1.rpgsave", "global.rpgsave", "old.rpgsave"});
    // renaming and deleting files of the archive
    CHECK(mv(G + "/www/save/old.rpgsave", G + "/www/save/old2.rpgsave") == 0 && !has(G + "/www/save/old.rpgsave"));
    CHECK(rd(G + "/www/save/old2.rpgsave") == "OLD");
    CHECK(rm(G + "/www/js/plugins.js") == 0 && !has(G + "/www/js/plugins.js") && rd(G + "/www/js/plugins.js") == "<none>");
    CHECK(D()->rmdir_r(&R, (G + "/www").c_str()) == -1 && R._errno == ENOTEMPTY);
    CHECK(D()->rmdir_r(&R, (G + "/empty").c_str()) == 0 && !has(G + "/empty"));
    CHECK(mv(G + "/new", G + "/new2") == 0 && rd(G + "/new2/a.txt") == "a" && !has(G + "/new/a.txt") && !has(G + "/new"));
    // deleted, written again, deleted again
    CHECK(wr(G + "/www/js/plugins.js", "again") && rd(G + "/www/js/plugins.js") == "again");
    CHECK(rm(G + "/www/js/plugins.js") == 0 && !has(G + "/www/js/plugins.js"));

    // the next start: everything as it was left
    const L rootList = ls(G), saveList = ls(G + "/www/save");
    sw2zip::unmount(G);
    CHECK(sw2zip_covers((G + "/www").c_str()) == 0 && rd(G + "/www/data/System.json") == "<none>");
    CHECK(!sw2zip::isUnpacked(G) && sw2zip::isUnpacked("sdmc:/games/Both"));
    CHECK(sw2zip::mount(G, sw2zip::partsOf(G), &err));
    CHECK(ls(G) == rootList && ls(G + "/www/save") == saveList && rd(G + "/Game.ini") == "changed");
    CHECK(!has(G + "/www/js/plugins.js") && !has(G + "/empty") && sw2zip::deletedIn(G).size() == 4);
    CHECK(rd(G + "/www/data/System.json") == slurp(src / "www/data/System.json"));

    // many threads at once, and an archive unmounted while one of its files is open
    std::atomic<int> bad{0};
    std::vector<std::thread> ts;
    for (int t = 0; t < 6; t++) {
        ts.emplace_back([&, t] {
            for (int i = 0; i < 40; i++) {
                if (rd(S + "/www/img/big.bin") != big) bad++;
                if (!wr(S + "/www/save/t" + std::to_string(t), std::to_string(i))) bad++;
                ls(S + "/www/save");
            }
        });
    }
    for (auto& t : ts) t.join();
    CHECK(bad == 0 && ls(S + "/www/save").size() == 8);
    {
        F f(S + "/www/img/big.bin");
        sw2zip::unmount(S);
        CHECK(f.ok && f.all() == big);
    }
    std::cout << "ZIPFS TESTS PASSED (" << g_checks << " checks, " << files << " files compared)\n";
    return 0;
}
