// Small JSON reader/writer for sw2rpgmgl.json and launcher.json, shared by the launcher and the WOLF engine.
// A change keeps the rest of the file as it was.
#pragma once

#include <cctype>
#include <cstdio>
#include <cstring>
#include <string>
#include <utility>
#include <vector>

namespace sw2json {

// Small JSON value: enough to edit the settings file while keeping everything else in it as it was.
struct JVal {
    enum Type { Null, Bool, Num, Str, Arr, Obj } type = Null;
    bool b = false;
    std::string s;  // string, or the text of a number
    std::vector<JVal> arr;
    std::vector<std::pair<std::string, JVal>> obj;
};

struct JParser {
    const std::string& t;
    size_t i = 0;
    void ws() {
        while (i < t.size() && (t[i] == ' ' || t[i] == '\t' || t[i] == '\n' || t[i] == '\r')) i++;
    }
    bool lit(const char* w) {
        size_t n = strlen(w);
        if (t.compare(i, n, w) == 0) { i += n; return true; }
        return false;
    }
    bool hex4(unsigned& cp) {
        if (i + 4 > t.size()) return false;
        cp = 0;
        for (int k = 0; k < 4; k++) {
            char c = t[i++];
            cp <<= 4;
            if (c >= '0' && c <= '9') cp |= static_cast<unsigned>(c - '0');
            else if (c >= 'a' && c <= 'f') cp |= static_cast<unsigned>(c - 'a' + 10);
            else if (c >= 'A' && c <= 'F') cp |= static_cast<unsigned>(c - 'A' + 10);
            else return false;
        }
        return true;
    }
    static void putUtf8(std::string& o, unsigned cp) {
        if (cp < 0x80) o.push_back(static_cast<char>(cp));
        else if (cp < 0x800) { o.push_back(static_cast<char>(0xC0 | (cp >> 6))); o.push_back(static_cast<char>(0x80 | (cp & 0x3F))); }
        else if (cp < 0x10000) {
            o.push_back(static_cast<char>(0xE0 | (cp >> 12)));
            o.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
            o.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        } else {
            o.push_back(static_cast<char>(0xF0 | (cp >> 18)));
            o.push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
            o.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
            o.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        }
    }
    bool str(std::string& o) {
        if (i >= t.size() || t[i] != '"') return false;
        i++;
        while (i < t.size()) {
            char c = t[i++];
            if (c == '"') return true;
            if (c != '\\') { o.push_back(c); continue; }
            if (i >= t.size()) return false;
            char e = t[i++];
            switch (e) {
                case '"': case '\\': case '/': o.push_back(e); break;
                case 'b': o.push_back('\b'); break;
                case 'f': o.push_back('\f'); break;
                case 'n': o.push_back('\n'); break;
                case 'r': o.push_back('\r'); break;
                case 't': o.push_back('\t'); break;
                case 'u': {
                    unsigned cp = 0;
                    if (!hex4(cp)) return false;
                    if (cp >= 0xD800 && cp < 0xDC00 && t.compare(i, 2, "\\u") == 0) {
                        i += 2;
                        unsigned lo = 0;
                        if (!hex4(lo)) return false;
                        if (lo >= 0xDC00 && lo < 0xE000) cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
                    }
                    putUtf8(o, cp);
                    break;
                }
                default: return false;
            }
        }
        return false;
    }
    bool val(JVal& v, int depth = 0) {
        if (depth > 32) return false;
        ws();
        if (i >= t.size()) return false;
        const char c = t[i];
        if (c == '{') {
            v.type = JVal::Obj;
            i++;
            ws();
            if (i < t.size() && t[i] == '}') { i++; return true; }
            for (;;) {
                ws();
                std::string k;
                if (!str(k)) return false;
                ws();
                if (i >= t.size() || t[i] != ':') return false;
                i++;
                JVal x;
                if (!val(x, depth + 1)) return false;
                v.obj.emplace_back(std::move(k), std::move(x));
                ws();
                if (i < t.size() && t[i] == ',') { i++; continue; }
                if (i < t.size() && t[i] == '}') { i++; return true; }
                return false;
            }
        }
        if (c == '[') {
            v.type = JVal::Arr;
            i++;
            ws();
            if (i < t.size() && t[i] == ']') { i++; return true; }
            for (;;) {
                JVal x;
                if (!val(x, depth + 1)) return false;
                v.arr.push_back(std::move(x));
                ws();
                if (i < t.size() && t[i] == ',') { i++; continue; }
                if (i < t.size() && t[i] == ']') { i++; return true; }
                return false;
            }
        }
        if (c == '"') { v.type = JVal::Str; return str(v.s); }
        if (lit("true")) { v.type = JVal::Bool; v.b = true; return true; }
        if (lit("false")) { v.type = JVal::Bool; v.b = false; return true; }
        if (lit("null")) { v.type = JVal::Null; return true; }
        const size_t st = i;
        while (i < t.size() && (std::isdigit(static_cast<unsigned char>(t[i])) || t[i] == '+' || t[i] == '-' ||
                                t[i] == '.' || t[i] == 'e' || t[i] == 'E')) {
            i++;
        }
        if (i == st) return false;
        v.type = JVal::Num;
        v.s = t.substr(st, i - st);
        return true;
    }
};

inline bool parseJson(const std::string& text, JVal& out) {
    JParser p{text};
    if (text.compare(0, 3, "\xEF\xBB\xBF") == 0) p.i = 3;
    p.ws();
    if (p.i >= text.size()) { out = JVal{}; out.type = JVal::Obj; return true; }  // empty file
    if (!p.val(out)) return false;
    p.ws();
    return p.i == text.size();
}

inline void jsonEscape(std::string& o, const std::string& s) {
    o += '"';
    for (unsigned char c : s) {
        if (c == '"' || c == '\\') { o += '\\'; o += static_cast<char>(c); }
        else if (c == '\n') o += "\\n";
        else if (c == '\r') o += "\\r";
        else if (c == '\t') o += "\\t";
        else if (c < 0x20) { char b[8]; snprintf(b, sizeof(b), "\\u%04x", c); o += b; }
        else o += static_cast<char>(c);
    }
    o += '"';
}

inline void jsonWrite(std::string& o, const JVal& v, int ind) {
    switch (v.type) {
        case JVal::Null: o += "null"; break;
        case JVal::Bool: o += v.b ? "true" : "false"; break;
        case JVal::Num: o += v.s; break;
        case JVal::Str: jsonEscape(o, v.s); break;
        case JVal::Arr: {
            if (v.arr.empty()) { o += "[]"; break; }
            bool flat = true;
            for (const auto& x : v.arr) flat = flat && x.type != JVal::Arr && x.type != JVal::Obj;
            if (flat) {
                o += '[';
                for (size_t k = 0; k < v.arr.size(); k++) { if (k) o += ", "; jsonWrite(o, v.arr[k], ind); }
                o += ']';
                break;
            }
            o += "[\n";
            for (size_t k = 0; k < v.arr.size(); k++) {
                o.append(static_cast<size_t>(ind + 2), ' ');
                jsonWrite(o, v.arr[k], ind + 2);
                if (k + 1 < v.arr.size()) o += ',';
                o += '\n';
            }
            o.append(static_cast<size_t>(ind), ' ');
            o += ']';
            break;
        }
        case JVal::Obj: {
            if (v.obj.empty()) { o += "{}"; break; }
            o += "{\n";
            for (size_t k = 0; k < v.obj.size(); k++) {
                o.append(static_cast<size_t>(ind + 2), ' ');
                jsonEscape(o, v.obj[k].first);
                o += ": ";
                jsonWrite(o, v.obj[k].second, ind + 2);
                if (k + 1 < v.obj.size()) o += ',';
                o += '\n';
            }
            o.append(static_cast<size_t>(ind), ' ');
            o += '}';
            break;
        }
    }
}

inline const JVal* jsonGet(const JVal& o, const std::string& key) {
    for (const auto& [k, v] : o.obj) if (k == key) return &v;
    return nullptr;
}
inline void jsonSet(JVal& o, const std::string& key, JVal v) {
    for (auto& [k, x] : o.obj) if (k == key) { x = std::move(v); return; }
    o.obj.emplace_back(key, std::move(v));
}
inline void jsonRemove(JVal& o, const std::string& key) {
    for (size_t k = 0; k < o.obj.size(); k++) {
        if (o.obj[k].first == key) { o.obj.erase(o.obj.begin() + static_cast<long>(k)); return; }
    }
}

}  // namespace sw2json
