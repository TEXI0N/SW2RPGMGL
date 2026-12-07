// Runs asm.js style code (wasm2js output, e.g. the Live2D Cubism Core embedded in games) in a native register
// interpreter. V8 has no JIT here, so a Live2D model update takes ~20 ms as JavaScript.
// The code stays the game's own: its source text is compiled to bytecode when the game starts. Whatever this
// subset does not know makes a function a trap; the caller then runs the original JavaScript instead.
// Plain C++, no V8: also built and tested on the PC.
#pragma once
#include <math.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include <string>
#include <string_view>
#include <unordered_map>
#include <vector>

namespace nx_asmjs {

// ---------------------------------------------------------------------------------------------- lexer, parser

enum class N : uint8_t {
	Num, Str, Id, Seq, Assign, Cond, Bin, And, Or, Un, Pre, Post, Call, Index, Member, New, Func, Object, Array,
	// statements
	Block, Var, Expr, If, For, While, DoWhile, Switch, Case, Break, Continue, Return, Label, Empty, Throw
};

enum class Op : uint8_t { None, Add, Sub, Mul, Div, Mod, And, Or, Xor, Shl, Shr, Ushr, Lt, Le, Gt, Ge, Eq, Ne, Not, BitNot, Plus, Neg, Void, Typeof };

struct Node {
	N t;
	Op op = Op::None;
	double num = 0;
	std::string_view s;
	std::vector<Node *> k; // children; nullptr = absent
};

struct Ast {
	std::vector<Node *> all;
	~Ast() { for (Node *n : all) delete n; }
	Node *make(N t) { Node *n = new Node(); n->t = t; all.push_back(n); return n; }
};

enum class T : uint8_t { End, Num, Str, Id, P };

class Parser {
public:
	Parser(std::string_view src, Ast &ast) : src_(src), ast_(ast) { next(); }
	bool ok() const { return ok_; }

	// "function(a,b){...}"
	Node *function_source() {
		if (!is_id("function")) return fail();
		next();
		return func();
	}

private:
	std::string_view src_;
	Ast &ast_;
	size_t pos_ = 0;
	bool ok_ = true;
	bool nl_ = false;
	int depth_ = 0;
	T tok_ = T::End;
	std::string_view text_;
	double num_ = 0;

	struct Deep {
		Parser &p;
		explicit Deep(Parser &q) : p(q) { if (++p.depth_ > 600) p.ok_ = false; }
		~Deep() { --p.depth_; }
	};

	Node *fail() { ok_ = false; return ast_.make(N::Empty); }
	static bool id_start(char c) { return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_' || c == '$' || (uint8_t)c >= 0x80; }
	static bool digit(char c) { return c >= '0' && c <= '9'; }

	void next() {
		nl_ = false;
		const size_t n = src_.size();
		for (;;) {
			while (pos_ < n && (src_[pos_] == ' ' || src_[pos_] == '\n' || src_[pos_] == '\r' || src_[pos_] == '\t')) {
				if (src_[pos_] == '\n') nl_ = true;
				pos_++;
			}
			if (pos_ + 1 < n && src_[pos_] == '/' && src_[pos_ + 1] == '/') {
				while (pos_ < n && src_[pos_] != '\n') pos_++;
			} else if (pos_ + 1 < n && src_[pos_] == '/' && src_[pos_ + 1] == '*') {
				const size_t e = src_.find("*/", pos_ + 2);
				pos_ = e == std::string_view::npos ? n : e + 2;
			} else break;
		}
		if (pos_ >= n || !ok_) { tok_ = T::End; text_ = {}; return; }
		const size_t b = pos_;
		const char c = src_[b];
		if (id_start(c)) {
			while (pos_ < n && (id_start(src_[pos_]) || digit(src_[pos_]))) pos_++;
			tok_ = T::Id;
			text_ = src_.substr(b, pos_ - b);
			return;
		}
		if (digit(c) || (c == '.' && b + 1 < n && digit(src_[b + 1]))) {
			tok_ = T::Num;
			if (c == '0' && b + 1 < n && (src_[b + 1] == 'x' || src_[b + 1] == 'X')) {
				pos_ += 2;
				num_ = 0;
				for (; pos_ < n; pos_++) {
					const char h = src_[pos_];
					int v;
					if (digit(h)) v = h - '0';
					else if (h >= 'a' && h <= 'f') v = h - 'a' + 10;
					else if (h >= 'A' && h <= 'F') v = h - 'A' + 10;
					else break;
					num_ = num_ * 16 + v;
				}
			} else {
				while (pos_ < n && (digit(src_[pos_]) || src_[pos_] == '.')) pos_++;
				if (pos_ < n && (src_[pos_] == 'e' || src_[pos_] == 'E')) {
					pos_++;
					if (pos_ < n && (src_[pos_] == '+' || src_[pos_] == '-')) pos_++;
					while (pos_ < n && digit(src_[pos_])) pos_++;
				}
				num_ = strtod(std::string(src_.substr(b, pos_ - b)).c_str(), nullptr);
			}
			text_ = src_.substr(b, pos_ - b);
			return;
		}
		if (c == '"' || c == '\'') {
			pos_++;
			while (pos_ < n && src_[pos_] != c) pos_ += src_[pos_] == '\\' ? 2 : 1;
			if (pos_ >= n) { ok_ = false; tok_ = T::End; return; }
			tok_ = T::Str;
			text_ = src_.substr(b + 1, pos_ - b - 1);
			pos_++;
			return;
		}
		static const char *const ops[] = {">>>=", "===", "!==", ">>>", "<<=", ">>=", "==", "!=", "<=", ">=", "&&", "||", "++", "--", "<<", ">>", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^="};
		tok_ = T::P;
		for (const char *o : ops) {
			const size_t l = strlen(o);
			if (src_.compare(b, l, o) == 0) {
				text_ = src_.substr(b, l);
				pos_ += l;
				return;
			}
		}
		if (!strchr("(){}[];,<>+-*/%&|^!~?:=.", c)) { ok_ = false; tok_ = T::End; return; }
		text_ = src_.substr(b, 1);
		pos_++;
	}

	bool is(const char *p) const { return tok_ == T::P && text_ == p; }
	bool is_id(const char *p) const { return tok_ == T::Id && text_ == p; }
	bool eat(const char *p) { if (!is(p)) return false; next(); return true; }
	bool eat_id(const char *p) { if (!is_id(p)) return false; next(); return true; }
	void need(const char *p) { if (!eat(p)) ok_ = false; }
	void semi() { if (!eat(";") && !is("}") && tok_ != T::End && !nl_) ok_ = false; }

	// After `function`: optional name, parameters, body. k = [params..., body], s = name, num = parameter count
	Node *func() {
		Deep d(*this);
		Node *f = ast_.make(N::Func);
		if (tok_ == T::Id) { f->s = text_; next(); }
		need("(");
		while (ok_ && !is(")")) {
			if (tok_ != T::Id) return fail();
			Node *p = ast_.make(N::Id);
			p->s = text_;
			f->k.push_back(p);
			next();
			if (!eat(",")) break;
		}
		need(")");
		f->num = (double)f->k.size();
		f->k.push_back(block());
		return f;
	}

	Node *block() {
		Node *b = ast_.make(N::Block);
		need("{");
		while (ok_ && !is("}") && tok_ != T::End) b->k.push_back(statement());
		need("}");
		return b;
	}

	Node *var_list() {
		Node *v = ast_.make(N::Var);
		do {
			if (tok_ != T::Id) return fail();
			Node *a = ast_.make(N::Assign);
			Node *id = ast_.make(N::Id);
			id->s = text_;
			next();
			a->k = {id, nullptr};
			if (eat("=")) a->k[1] = assign();
			v->k.push_back(a);
		} while (ok_ && eat(","));
		return v;
	}

	Node *statement() {
		Deep d(*this);
		if (!ok_) return fail();
		if (is("{")) return block();
		if (eat(";")) return ast_.make(N::Empty);
		if (tok_ == T::Id) {
			if (is_id("var") || is_id("let") || is_id("const")) { next(); Node *v = var_list(); semi(); return v; }
			if (eat_id("if")) {
				Node *n = ast_.make(N::If);
				need("(");
				n->k.push_back(expression());
				need(")");
				n->k.push_back(statement());
				n->k.push_back(eat_id("else") ? statement() : nullptr);
				return n;
			}
			if (eat_id("for")) {
				Node *n = ast_.make(N::For);
				need("(");
				Node *init = nullptr;
				if (!is(";")) {
					if (eat_id("var") || eat_id("let")) init = var_list();
					else { init = ast_.make(N::Expr); init->k.push_back(expression()); }
				}
				need(";");
				Node *cond = is(";") ? nullptr : expression();
				need(";");
				Node *step = is(")") ? nullptr : expression();
				need(")");
				n->k = {init, cond, step, statement()};
				return n;
			}
			if (eat_id("while")) {
				Node *n = ast_.make(N::While);
				need("(");
				n->k.push_back(expression());
				need(")");
				n->k.push_back(statement());
				return n;
			}
			if (eat_id("do")) {
				Node *n = ast_.make(N::DoWhile);
				Node *body = statement();
				if (!eat_id("while")) return fail();
				need("(");
				n->k = {body, expression()};
				need(")");
				eat(";");
				return n;
			}
			if (eat_id("switch")) {
				Node *n = ast_.make(N::Switch);
				need("(");
				n->k.push_back(expression());
				need(")");
				need("{");
				while (ok_ && !is("}")) {
					Node *c = ast_.make(N::Case);
					if (eat_id("default")) c->k.push_back(nullptr);
					else if (eat_id("case")) c->k.push_back(expression());
					else return fail();
					need(":");
					while (ok_ && !is("}") && !is_id("case") && !is_id("default")) c->k.push_back(statement());
					n->k.push_back(c);
				}
				need("}");
				return n;
			}
			if (is_id("break") || is_id("continue")) {
				Node *n = ast_.make(is_id("break") ? N::Break : N::Continue);
				next();
				if (tok_ == T::Id && !nl_) { n->s = text_; next(); }
				semi();
				return n;
			}
			if (eat_id("return")) {
				Node *n = ast_.make(N::Return);
				n->k.push_back(is(";") || is("}") || nl_ ? nullptr : expression());
				semi();
				return n;
			}
			if (eat_id("throw")) {
				Node *n = ast_.make(N::Throw);
				n->k.push_back(expression());
				semi();
				return n;
			}
			if (eat_id("function")) return func();
			if (is_id("try") || is_id("with") || is_id("class")) return fail();
			// label?
			const size_t save = pos_;
			const std::string_view name = text_;
			const bool nl = nl_;
			next();
			if (is(":")) {
				next();
				Node *n = ast_.make(N::Label);
				n->s = name;
				n->k.push_back(statement());
				return n;
			}
			pos_ = save;
			tok_ = T::Id;
			text_ = name;
			nl_ = nl;
		}
		Node *n = ast_.make(N::Expr);
		n->k.push_back(expression());
		semi();
		return n;
	}

	Node *expression() {
		Node *e = assign();
		if (!is(",")) return e;
		Node *s = ast_.make(N::Seq);
		s->k.push_back(e);
		while (ok_ && eat(",")) s->k.push_back(assign());
		return s;
	}

	Node *assign() {
		Deep d(*this);
		if (!ok_) return fail();
		Node *l = conditional();
		if (tok_ != T::P) return l;
		Op op = Op::None;
		if (text_ == "=") op = Op::None;
		else if (text_ == "+=") op = Op::Add;
		else if (text_ == "-=") op = Op::Sub;
		else if (text_ == "*=") op = Op::Mul;
		else if (text_ == "/=") op = Op::Div;
		else if (text_ == "%=") op = Op::Mod;
		else if (text_ == "&=") op = Op::And;
		else if (text_ == "|=") op = Op::Or;
		else if (text_ == "^=") op = Op::Xor;
		else if (text_ == "<<=") op = Op::Shl;
		else if (text_ == ">>=") op = Op::Shr;
		else if (text_ == ">>>=") op = Op::Ushr;
		else return l;
		if (l->t != N::Id && l->t != N::Index && l->t != N::Member) return fail();
		next();
		Node *a = ast_.make(N::Assign);
		a->op = op;
		a->k = {l, assign()};
		return a;
	}

	Node *conditional() {
		Node *c = binary(0);
		if (!eat("?")) return c;
		Node *n = ast_.make(N::Cond);
		Node *a = assign();
		need(":");
		n->k = {c, a, assign()};
		return n;
	}

	int prec(Op *op) const {
		*op = Op::None;
		if (tok_ != T::P) return -1;
		if (text_ == "||") return 1;
		if (text_ == "&&") return 2;
		if (text_ == "|") { *op = Op::Or; return 3; }
		if (text_ == "^") { *op = Op::Xor; return 4; }
		if (text_ == "&") { *op = Op::And; return 5; }
		if (text_ == "==" || text_ == "===") { *op = Op::Eq; return 6; }
		if (text_ == "!=" || text_ == "!==") { *op = Op::Ne; return 6; }
		if (text_ == "<") { *op = Op::Lt; return 7; }
		if (text_ == "<=") { *op = Op::Le; return 7; }
		if (text_ == ">") { *op = Op::Gt; return 7; }
		if (text_ == ">=") { *op = Op::Ge; return 7; }
		if (text_ == "<<") { *op = Op::Shl; return 8; }
		if (text_ == ">>") { *op = Op::Shr; return 8; }
		if (text_ == ">>>") { *op = Op::Ushr; return 8; }
		if (text_ == "+") { *op = Op::Add; return 9; }
		if (text_ == "-") { *op = Op::Sub; return 9; }
		if (text_ == "*") { *op = Op::Mul; return 10; }
		if (text_ == "/") { *op = Op::Div; return 10; }
		if (text_ == "%") { *op = Op::Mod; return 10; }
		return -1;
	}

	Node *binary(int min) {
		Deep d(*this);
		Node *l = unary();
		for (;;) {
			Op op;
			const int p = prec(&op);
			if (!ok_ || p < 0 || p < min) return l;
			next();
			Node *r = binary(p + 1);
			Node *n = ast_.make(p == 1 ? N::Or : p == 2 ? N::And : N::Bin);
			n->op = op;
			n->k = {l, r};
			l = n;
		}
	}

	Node *unary() {
		Deep d(*this);
		if (!ok_) return fail();
		Op op = Op::None;
		if (is("!")) op = Op::Not;
		else if (is("~")) op = Op::BitNot;
		else if (is("+")) op = Op::Plus;
		else if (is("-")) op = Op::Neg;
		else if (is_id("void")) op = Op::Void;
		else if (is_id("typeof")) op = Op::Typeof;
		if (op != Op::None) {
			next();
			Node *n = ast_.make(N::Un);
			n->op = op;
			n->k.push_back(unary());
			if (op == Op::Neg && n->k[0]->t == N::Num) { // literal
				n->t = N::Num;
				n->num = -n->k[0]->num;
				n->k.clear();
			}
			return n;
		}
		if (is("++") || is("--")) {
			Node *n = ast_.make(N::Pre);
			n->op = is("++") ? Op::Add : Op::Sub;
			next();
			n->k.push_back(unary());
			return n;
		}
		Node *e = postfix(primary());
		if ((is("++") || is("--")) && !nl_) {
			Node *n = ast_.make(N::Post);
			n->op = is("++") ? Op::Add : Op::Sub;
			next();
			n->k.push_back(e);
			return n;
		}
		return e;
	}

	Node *postfix(Node *e, bool calls = true) {
		while (ok_) {
			if (eat("[")) {
				Node *n = ast_.make(N::Index);
				Node *i = expression();
				need("]");
				if (i->t == N::Str) { n->t = N::Member; n->s = i->s; n->k = {e}; }
				else n->k = {e, i};
				e = n;
			} else if (eat(".")) {
				Node *n = ast_.make(N::Member);
				if (tok_ != T::Id) return fail();
				n->s = text_;
				n->k = {e};
				next();
				e = n;
			} else if (calls && is("(")) {
				Node *n = ast_.make(N::Call);
				n->k.push_back(e);
				args(n);
				e = n;
			} else break;
		}
		return e;
	}

	void args(Node *n) {
		need("(");
		while (ok_ && !is(")")) {
			n->k.push_back(assign());
			if (!eat(",")) break;
		}
		need(")");
	}

	Node *primary() {
		if (!ok_) return fail();
		if (tok_ == T::Num) { Node *n = ast_.make(N::Num); n->num = num_; next(); return n; }
		if (tok_ == T::Str) { Node *n = ast_.make(N::Str); n->s = text_; next(); return n; }
		if (eat("(")) { Node *e = expression(); need(")"); return e; }
		if (eat("[")) {
			Node *n = ast_.make(N::Array);
			while (ok_ && !is("]")) { n->k.push_back(assign()); if (!eat(",")) break; }
			need("]");
			return n;
		}
		if (eat("{")) { // k = values, each wrapped in Label(name)
			Node *n = ast_.make(N::Object);
			while (ok_ && !is("}")) {
				Node *p = ast_.make(N::Label);
				if (tok_ != T::Id && tok_ != T::Str) return fail();
				p->s = text_;
				next();
				if (is("(")) p->k.push_back(func()); // shorthand method
				else if (eat(":")) p->k.push_back(assign());
				else { Node *v = ast_.make(N::Id); v->s = p->s; p->k.push_back(v); }
				n->k.push_back(p);
				if (!eat(",")) break;
			}
			need("}");
			return n;
		}
		if (tok_ == T::Id) {
			if (eat_id("function")) return func();
			if (eat_id("new")) {
				Node *n = ast_.make(N::New);
				n->k.push_back(postfix(primary(), false));
				if (is("(")) args(n);
				return n;
			}
			Node *n = ast_.make(N::Id);
			n->s = text_;
			next();
			return n;
		}
		return fail();
	}
};

// ------------------------------------------------------------------------------------------------- bytecode

#define NX_ASMJS_OPS(X) \
	X(TRAP) X(MOV) X(JMP) X(JZ) X(JNZ) X(JZD) X(JNZD) \
	X(ADD) X(SUB) X(NEG) X(ADD32) X(SUB32) X(TOI32) X(AND) X(OR) X(XOR) X(NOT) X(SHL) X(SHR) X(USHR) X(IMUL) X(CLZ) X(MODI) \
	X(LT) X(LE) X(GT) X(GE) X(EQ) X(NE) X(LNOT) \
	X(LTD) X(LED) X(GTD) X(GED) X(EQD) X(NED) X(LNOTD) \
	X(JLT) X(JLE) X(JGT) X(JGE) X(JEQ) X(JNE) \
	X(JLTD) X(JLED) X(JGTD) X(JGED) X(JEQD) X(JNED) X(JNLTD) X(JNLED) X(JNGTD) X(JNGED) \
	X(I2D) X(D2I) X(FROUND) X(DADD) X(DSUB) X(DMUL) X(DDIV) X(DMOD) X(DNEG) X(DABS) X(DMIN) X(DMAX) X(DFLOOR) X(DCEIL) X(DSQRT) X(DMATH1) X(DMATH2) \
	X(FADD) X(FSUB) X(FMUL) X(FDIV) \
	X(LDFX) X(LD32X) X(LD8) X(LD8U) X(LD16) X(LD16U) X(LD32) X(LD32U) X(LDF) X(LDD) X(ST8) X(ST16) X(ST32) X(STF) X(STFX) X(STD) \
	X(SLD32) X(SLDF) X(SLDD) X(SST32) X(SSTF) X(SSTD) \
	X(LDG) X(STG) X(ARG) X(CALL) X(CALLI) X(RET)

enum I : uint16_t {
#define X(n) I_##n,
	NX_ASMJS_OPS(X)
#undef X
};

struct Ins {
	uint16_t op, a, b, c;
	int64_t imm;
};

union Reg {
	int64_t i;
	double d;
};

inline int32_t to_int32(double d) {
	if (d > -2147483649.0 && d < 2147483648.0) return (int32_t)d;
	if (!isfinite(d)) return 0;
	double m = fmod(trunc(d), 4294967296.0);
	if (m < 0) m += 4294967296.0;
	return (int32_t)(uint32_t)m;
}

// int32, any other integer (sums before `|0`, uint32), double
enum Ty : uint8_t { TyNone, TyI32, TyInt, TyDbl };
// Math functions the older Emscripten builds import (Math.sin...): index in DMATH1 / DMATH2's imm
inline int math1_index(std::string_view n) {
	static const char *const names[] = {"sin", "cos", "tan", "asin", "acos", "atan", "exp", "log"};
	for (int i = 0; i < 8; i++) if (n == names[i]) return i;
	return -1;
}
inline double math1(int i, double x) {
	switch (i) {
	case 0: return sin(x);
	case 1: return cos(x);
	case 2: return tan(x);
	case 3: return asin(x);
	case 4: return acos(x);
	case 5: return atan(x);
	case 6: return exp(x);
	default: return log(x);
	}
}
inline double math2(int i, double x, double y) {
	if (i == 0) return atan2(x, y);
	// Math.pow: JS gives NaN for (+-1) ** +-Infinity and 1 ** NaN, C gives 1
	if (y != y || ((x == 1 || x == -1) && (y == INFINITY || y == -INFINITY))) return NAN;
	return pow(x, y);
}

inline bool is_int(Ty t) { return t == TyI32 || t == TyInt; }

struct Function {
	Node *node = nullptr;
	std::string_view name;
	std::vector<std::string_view> locals; // parameters first
	std::unordered_map<std::string_view, int> index;
	std::vector<Ty> types;
	int params = 0;
	Ty ret = TyNone;
	const Function *outer = nullptr; // a function expression inside another function
	// compiled
	bool compiled = false, trap = false;
	uint32_t dmask = 0; // double parameters
	int nregs = 0, const_base = 0;
	std::vector<Reg> consts;
	std::vector<Ins> code;
};

struct View { bool scratch; uint8_t size; bool flt, sgn; };

class Module {
public:
	std::string error;

	// The source of `function(env, memory, table){...return {csmUpdateModel: function(a){...}, ...}}` (wasm2js) or
	// `function(global, env, buffer){"almost asm"; ... var na=[f,g]; return {_csmUpdateModel: Ia, ...}}` (older
	// Emscripten asm.js: typed array constructors through aliases, function tables as arrays). The caller puts the
	// numbers of `env.X|0` imports into the text.
	bool load(std::string source) {
		src_ = std::move(source);
		Parser p(src_, ast_);
		root_ = p.function_source();
		if (!p.ok() || root_->t != N::Func || root_->num != 3) return err("not parsed");
		table_name_ = root_->k[2]->s;
		for (Node *s : root_->k[3]->k) top(s);
		if (views_.empty() || intrinsics_.empty() || exports_.empty()) return err("not an asm.js module");
		return true;
	}

	// Index of the exported function, or -1
	int entry(std::string_view name) {
		auto it = exports_.find(name);
		if (it == exports_.end()) { err("no such export"); return -1; }
		if (!analyzed_) { analyze(); analyzed_ = true; }
		return it->second;
	}
	bool usable(int f) { return f >= 0 && f < (int)fns_.size() && !compiled(f).trap; }
	size_t function_count() const { return fns_.size(); }
	const Function &function(int f) const { return *fns_[f]; }

	// false: trapped, memory may be half updated
	bool call(int f, uint8_t *heap, size_t heap_size, const double *args, int argc, double *result) {
		Function &fn = compiled(f);
		if (fn.trap || heap_size > 0x80000000u) return false;
		if (stack_.empty()) stack_.resize(1 << 16);
		if (fn.nregs + 16 > (int)stack_.size()) return false;
		for (size_t g = 0; g < globals_.size(); g++) global_values_[g] = globals_[g].initial;
		for (int a = 0; a < fn.params; a++) {
			const double v = a < argc ? args[a] : 0;
			if (fn.types[a] == TyDbl) stack_[a].d = v;
			else stack_[a].i = (int64_t)v;
		}
		Reg r;
		r.i = 0;
		if (!run(fn, stack_.data(), heap, (uint32_t)heap_size, &r, 0)) return false;
		if (result) *result = fn.ret == TyDbl ? r.d : is_int(fn.ret) ? (double)r.i : 0;
		return true;
	}

private:
	struct Global { std::string_view name; double initial; };
	std::string src_;
	Ast ast_;
	Node *root_ = nullptr;
	std::string_view table_name_;
	std::unordered_map<std::string_view, View> views_;
	std::unordered_map<std::string_view, std::string_view> intrinsics_;
	std::unordered_map<std::string_view, double> constants_;
	std::unordered_map<std::string_view, int> global_index_;
	std::vector<Global> globals_;
	std::vector<double> global_values_;
	std::vector<std::string_view> scratch_;
	std::unordered_map<std::string_view, int> fn_names_, exports_;
	std::unordered_map<const Node *, int> fn_nodes_;
	std::vector<Function *> fns_;
	std::vector<int> table_;
	std::unordered_map<std::string_view, int> tables_;       // `var na=[f,g]`: offset in table_
	std::unordered_map<std::string_view, std::string_view> ctors_; // `var a=global.Int8Array`
	std::vector<Reg> stack_;
	Reg scratch_mem_{};
	bool analyzed_ = false;
	bool changed_ = false;

	bool err(const char *m) { if (error.empty()) error = m; return false; }

public:
	Module() = default;
	Module(const Module &) = delete;
	~Module() { for (Function *f : fns_) delete f; }

private:
	// ------------------------------------------------------------------------------------------ module scope
	int add_fn(Node *n) {
		auto it = fn_nodes_.find(n);
		if (it != fn_nodes_.end()) return it->second;
		Function *f = new Function();
		f->node = n;
		f->name = n->s;
		f->params = (int)n->num;
		const int id = (int)fns_.size();
		fns_.push_back(f);
		fn_nodes_[n] = id;
		for (int i = 0; i < f->params; i++) local(*f, n->k[i]->s);
		declare(*f, n->k[f->params]);
		f->types.assign(f->locals.size(), TyI32);
		return id;
	}
	static void local(Function &f, std::string_view s) {
		if (f.index.emplace(s, (int)f.locals.size()).second) f.locals.push_back(s);
	}
	static void declare(Function &f, const Node *n) {
		if (!n || n->t == N::Func) return;
		if (n->t == N::Var) for (const Node *a : n->k) local(f, a->k[0]->s);
		for (const Node *c : n->k) declare(f, c);
	}

	// Last property name of `global.Math.imul`
	static std::string_view tail(const Node *n) {
		if (n->t == N::Member) return n->s;
		if (n->t == N::Id) return n->s;
		return {};
	}
	static bool math_member(const Node *n) {
		return n->t == N::Member && tail(n->k[0]) == "Math";
	}

	void define(std::string_view name, const Node *v) {
		if (!v) return;
		if (v->t == N::Assign && v->op == Op::None && v->k[0]->t == N::Id) { define(v->k[0]->s, v->k[1]); return; }
		if (v->t == N::Array) {
			const int base = (int)table_.size();
			tables_[name] = base;
			table_.resize(base + v->k.size(), -1);
			for (size_t i = 0; i < v->k.size(); i++)
				if (v->k[i] && v->k[i]->t == N::Id) pending_table_.push_back({base + (int)i, v->k[i]->s});
			return;
		}
		if (v->t == N::Member && v->k.size() == 1 && v->k[0]->t == N::Id && v->s.size() > 5 &&
		    v->s.substr(v->s.size() - 5) == "Array") {
			ctors_[name] = v->s;
			return;
		}
		if (v->t == N::New && v->k.size() == 2) {
			std::string_view c = tail(v->k[0]);
			if (auto ci = ctors_.find(c); ci != ctors_.end()) c = ci->second;
			const Node *arg = v->k[1];
			if (c == "ArrayBuffer") { scratch_.push_back(name); return; }
			View w{};
			if (c == "Int8Array") w = {false, 1, false, true};
			else if (c == "Uint8Array" || c == "Uint8ClampedArray") w = {false, 1, false, false};
			else if (c == "Int16Array") w = {false, 2, false, true};
			else if (c == "Uint16Array") w = {false, 2, false, false};
			else if (c == "Int32Array") w = {false, 4, false, true};
			else if (c == "Uint32Array") w = {false, 4, false, false};
			else if (c == "Float32Array") w = {false, 4, true, true};
			else if (c == "Float64Array") w = {false, 8, true, true};
			else return;
			if (arg->t == N::Id) for (std::string_view s : scratch_) if (s == arg->s) w.scratch = true;
			views_[name] = w;
			return;
		}
		if (math_member(v)) { intrinsics_[name] = v->s; return; }
		if (v->t == N::Member && v->s == "Infinity") { constants_[name] = INFINITY; return; }
		if (v->t == N::Member && v->s == "NaN") { constants_[name] = NAN; return; }
		if (v->t == N::Id && v->s == table_name_) { table_name_ = name; return; }
		if (v->t == N::Num && v->num == floor(v->num) && fabs(v->num) < 4294967296.0 && !global_index_.count(name)) {
			global_index_[name] = (int)globals_.size();
			globals_.push_back({name, v->num});
			global_values_.push_back(v->num);
		}
	}

	void top_expr(Node *e) {
		if (!e) return;
		if (e->t == N::Seq) { for (Node *c : e->k) top_expr(c); return; }
		if (e->t == N::Call) { // prelude data initializers: T(1024,"...")
			return;
		}
		if (e->t == N::Object) {
			for (Node *p : e->k) {
				Node *v = p->k[0];
				if (v->t == N::Func) exports_[p->s] = add_fn(v);
				else if (v->t == N::Id) pending_exports_.push_back({p->s, v->s});
			}
			return;
		}
		if (e->t != N::Assign || e->op != Op::None) return;
		Node *l = e->k[0], *r = e->k[1];
		if (l->t == N::Id) { define(l->s, r); return; }
		if (l->t == N::Index && l->k[0]->t == N::Id && l->k[0]->s == table_name_ && l->k[1]->t == N::Num) {
			const int i = (int)l->k[1]->num;
			if (i < 0 || i > 4096) return;
			if ((int)table_.size() <= i) table_.resize(i + 1, -1);
			if (r->t == N::Func) table_[i] = add_fn(r);
			else if (r->t == N::Id) pending_table_.push_back({i, r->s});
		}
	}

	std::vector<std::pair<std::string_view, std::string_view>> pending_exports_;
	std::vector<std::pair<int, std::string_view>> pending_table_;

	void top(Node *s) {
		switch (s->t) {
		case N::Func: fn_names_[s->s] = add_fn(s); break;
		case N::Var: for (Node *a : s->k) if (a->k[1]) { define(a->k[0]->s, a->k[1]); } break;
		case N::Expr: top_expr(s->k[0]); break;
		case N::Return: top_expr(s->k[0]); break;
		default: break;
		}
		if (s->t == N::Return || s == root_->k[3]->k.back()) {
			for (auto &p : pending_exports_) { auto it = fn_names_.find(p.second); if (it != fn_names_.end()) exports_[p.first] = it->second; }
		}
	}

	// ------------------------------------------------------------------------------------------------- types
	int fn_of(const Node *callee, Function &f) {
		if (callee->t == N::Func) {
			const int id = add_fn(const_cast<Node *>(callee));
			fns_[id]->outer = &f;
			return id;
		}
		if (callee->t != N::Id || f.index.count(callee->s)) return -1;
		// a named function expression calls itself
		if (!f.name.empty() && callee->s == f.name) { auto it = fn_nodes_.find(f.node); if (it != fn_nodes_.end()) return it->second; }
		auto it = fn_names_.find(callee->s);
		return it == fn_names_.end() ? -1 : it->second;
	}
	static Ty join(Ty a, Ty b) { return a > b ? a : b; }
	void raise(Ty &t, Ty v) { const Ty j = join(t, v); if (j != t) { t = j; changed_ = true; } }

	Ty type(Node *n, Function &f) {
		if (!n) return TyNone;
		switch (n->t) {
		case N::Num: return n->num == floor(n->num) && fabs(n->num) < 9007199254740992.0 && !(n->num == 0 && signbit(n->num)) ? (n->num == (double)to_int32(n->num) ? TyI32 : TyInt) : TyDbl;
		case N::Id: {
			auto it = f.index.find(n->s);
			if (it != f.index.end()) return f.types[it->second];
			return constants_.count(n->s) || n->s == "Infinity" || n->s == "NaN" ? TyDbl : TyInt;
		}
		case N::Seq: { Ty t = TyNone; for (Node *c : n->k) t = type(c, f); return t; }
		case N::Cond: { type(n->k[0], f); const Ty a = type(n->k[1], f); return join(a, type(n->k[2], f)); }
		case N::And: case N::Or: { const Ty a = type(n->k[0], f); return join(a, type(n->k[1], f)); }
		case N::Assign: {
			const Ty r = type(n->k[1], f);
			Node *l = n->k[0];
			Ty v = r;
			if (n->op != Op::None) v = bin_type(n->op, type(l, f), r);
			if (l->t == N::Id) {
				auto it = f.index.find(l->s);
				if (it != f.index.end()) { raise(f.types[it->second], v); return f.types[it->second]; }
				return TyInt;
			}
			if (l->t == N::Index) { type(l->k[0], f); type(l->k[1], f); }
			return v;
		}
		case N::Bin: { const Ty a = type(n->k[0], f), b = type(n->k[1], f); return bin_type(n->op, a, b); }
		case N::Un: {
			const Ty a = type(n->k[0], f);
			switch (n->op) {
			case Op::Plus: return TyDbl;
			case Op::Neg: return a == TyI32 ? TyInt : a;
			case Op::Void: return TyNone;
			default: return TyI32;
			}
		}
		case N::Pre: case N::Post: {
			const Ty t = join(TyInt, type(n->k[0], f));
			if (n->k[0]->t == N::Id) { auto it = f.index.find(n->k[0]->s); if (it != f.index.end()) raise(f.types[it->second], t); }
			return t;
		}
		case N::Index: {
			type(n->k[1], f);
			if (n->k[0]->t != N::Id || f.index.count(n->k[0]->s)) return TyInt;
			auto it = views_.find(n->k[0]->s);
			if (it == views_.end()) return TyInt;
			return it->second.flt ? TyDbl : it->second.size < 4 || it->second.sgn ? TyI32 : TyInt;
		}
		case N::Call: {
			std::vector<Ty> at;
			for (size_t i = 1; i < n->k.size(); i++) at.push_back(type(n->k[i], f));
			Node *c = n->k[0];
			const int id = fn_of(c, f);
			if (id >= 0) {
				for (size_t i = 0; i < at.size() && (int)i < fns_[id]->params; i++) raise(fns_[id]->types[i], at[i]);
				return fns_[id]->ret;
			}
			if (c->t == N::Id && !f.index.count(c->s)) {
				auto it = intrinsics_.find(c->s);
				if (it != intrinsics_.end()) return it->second == "imul" || it->second == "clz32" ? TyI32 : TyDbl;
			}
			if (c->t == N::Index) type(c->k[1], f);
			return TyInt; // table call; checked when it happens
		}
		case N::Var: for (Node *a : n->k) if (a->k[1]) { const Ty t = type(a->k[1], f); raise(f.types[f.index[a->k[0]->s]], t); } return TyNone;
		case N::Return: if (n->k[0]) { const Ty t = type(n->k[0], f); raise(f.ret, t); } return TyNone;
		case N::Func: return TyNone;
		default: for (Node *c : n->k) type(c, f); return TyNone;
		}
	}
	static Ty bin_type(Op op, Ty a, Ty b) {
		switch (op) {
		case Op::Add: case Op::Sub: case Op::Mod: return a == TyDbl || b == TyDbl ? TyDbl : TyInt;
		case Op::Mul: case Op::Div: return TyDbl;
		case Op::Ushr: return TyInt;
		default: return TyI32;
		}
	}

	void analyze() {
		// called from outside: any integer
		for (auto &e : exports_) for (int i = 0; i < fns_[e.second]->params; i++) fns_[e.second]->types[i] = TyInt;
		for (auto &p : pending_table_) { auto it = fn_names_.find(p.second); if (it != fn_names_.end()) table_[p.first] = it->second; }
		for (int t : table_) if (t >= 0) for (int i = 0; i < fns_[t]->params; i++) fns_[t]->types[i] = TyInt;
		do {
			changed_ = false;
			const size_t n = fns_.size();
			for (size_t i = 0; i < fns_.size(); i++) type(fns_[i]->node->k[fns_[i]->params], *fns_[i]);
			if (fns_.size() != n) changed_ = true;
		} while (changed_);
	}

	Function &compiled(int id) {
		Function &f = *fns_[id];
		if (!f.compiled) {
			f.compiled = true;
			Compiler c(*this, f);
			if (!c.compile()) { f.trap = true; f.code.assign(1, Ins{I_TRAP, 0, 0, 0, 0}); f.nregs = (int)f.locals.size(); f.consts.clear(); f.const_base = f.nregs; }
			for (int i = 0; i < f.params && i < 32; i++) if (f.types[i] == TyDbl) f.dmask |= 1u << i;
		}
		return f;
	}

	// ---------------------------------------------------------------------------------------------- compiler
	struct Val { int r; Ty t; };

	class Compiler {
	public:
		Compiler(Module &m, Function &f) : m_(m), f_(f) { next_ = max_ = (int)f.locals.size(); }

		// Uses a variable of the function around it?
		bool captures(const Node *n) const {
			if (!n || n->t == N::Func) return false;
			if (n->t == N::Id && !f_.index.count(n->s))
				for (const Function *o = f_.outer; o; o = o->outer) if (o->index.count(n->s)) return true;
			for (const Node *c : n->k) if (captures(c)) return true;
			return false;
		}

		bool compile() {
			if (captures(f_.node->k[f_.params])) return false;
			stmt(f_.node->k[f_.params]);
			emit(I_RET, zero(), 0, 0, 0);
			if (!ok_) return false;
			// constants live behind the temporaries
			f_.const_base = max_;
			f_.nregs = max_ + (int)f_.consts.size();
			if (f_.nregs > 4000 || f_.params > 16) return false;
			for (Ins &i : f_.code) {
				fix(i.a);
				fix(i.b);
				fix(i.c);
			}
			for (auto &fx : fixups_) f_.code[fx.first].imm = (int64_t)labels_[fx.second] - (int64_t)fx.first;
			return true;
		}

	private:
		static constexpr int CONST = 0x8000;
		Module &m_;
		Function &f_;
		bool ok_ = true;
		int next_, max_;
		std::vector<int> labels_;
		std::vector<std::pair<size_t, int>> fixups_;
		struct Jump { std::string_view label; int brk, cont; bool loop, sw; };
		std::vector<Jump> jumps_;
		std::string_view pending_label_;

		void fix(uint16_t &r) { if (r & CONST) r = (uint16_t)(f_.const_base + (r & ~CONST)); }
		Val bad() { ok_ = false; return {0, TyInt}; }
		int temp() { const int r = next_++; if (next_ > max_) max_ = next_; if (next_ > 4000) ok_ = false; return r; }
		int label() { labels_.push_back(-1); return (int)labels_.size() - 1; }
		void bind(int l) { labels_[l] = (int)f_.code.size(); }
		size_t emit(I op, int a, int b, int c, int64_t imm = 0) {
			f_.code.push_back({(uint16_t)op, (uint16_t)a, (uint16_t)b, (uint16_t)c, imm});
			return f_.code.size() - 1;
		}
		void jump(I op, int l, int a = 0, int b = 0) { fixups_.push_back({emit(op, a, b, 0, 0), l}); }
		int konst(Reg r) {
			for (size_t i = 0; i < f_.consts.size(); i++) if (f_.consts[i].i == r.i) return CONST | (int)i;
			f_.consts.push_back(r);
			return CONST | (int)(f_.consts.size() - 1);
		}
		int kint(int64_t v) { Reg r; r.i = v; return konst(r); }
		int kdbl(double v) { Reg r; r.d = v; return konst(r); }
		int zero() { return kint(0); }
		bool is_local(int r) const { return r < (int)f_.locals.size(); }
		bool is_const(int r) const { return (r & CONST) != 0; }

		int as_int(Val v) {
			if (v.t != TyDbl) return v.r;
			if (is_const(v.r)) return kint(to_int32(f_.consts[v.r & ~CONST].d));
			const int d = temp();
			emit(I_D2I, d, v.r, 0);
			return d;
		}
		int as_dbl(Val v) {
			if (v.t == TyDbl) return v.r;
			if (is_const(v.r)) return kdbl((double)f_.consts[v.r & ~CONST].i);
			const int d = temp();
			emit(I_I2D, d, v.r, 0);
			return d;
		}
		int conv(Val v, Ty t) { return t == TyDbl ? as_dbl(v) : v.t == TyDbl || (t == TyI32 && v.t == TyInt && !is_const(v.r)) ? (ok_ = false, 0) : v.r; }

		// Does evaluating `n` assign the local?
		static bool assigns(const Node *n, std::string_view name) {
			if (!n || n->t == N::Func) return false;
			if ((n->t == N::Assign || n->t == N::Pre || n->t == N::Post) && n->k[0]->t == N::Id && n->k[0]->s == name) return true;
			for (const Node *c : n->k) if (assigns(c, name)) return true;
			return false;
		}
		// Keep the value of `v` while `rest` is evaluated
		Val keep(Val v, const Node *rest) {
			if (!is_const(v.r) && is_local(v.r) && assigns(rest, f_.locals[v.r])) {
				const int t = temp();
				emit(I_MOV, t, v.r, 0);
				return {t, v.t};
			}
			return v;
		}

		static const Node *num_of(const Node *n) { return n && n->t == N::Num ? n : nullptr; }
		static bool is_zero(const Node *n) { return n->t == N::Num && n->num == 0; }

		// Expression as int32 (ToInt32 applied); sums may wrap
		int int32(Node *n) {
			if (n->t == N::Bin) {
				if (n->op == Op::Or && is_zero(n->k[1])) return int32(n->k[0]);
				if (n->op == Op::Or && is_zero(n->k[0])) return int32(n->k[1]);
				if ((n->op == Op::Add || n->op == Op::Sub) && m_.type(n->k[0], f_) != TyDbl && m_.type(n->k[1], f_) != TyDbl) {
					Val a = keep(expr(n->k[0]), n->k[1]);
					Val b = expr(n->k[1]);
					const int d = temp();
					emit(n->op == Op::Add ? I_ADD32 : I_SUB32, d, a.r, b.r);
					return d;
				}
			}
			Val v = expr(n);
			if (v.t == TyDbl) return as_int(v);
			if (is_const(v.r)) return kint((int32_t)f_.consts[v.r & ~CONST].i);
			if (v.t == TyI32) return v.r;
			const int d = temp();
			emit(I_TOI32, d, v.r, 0);
			return d;
		}
		// [ view, address register, offset ]
		// `reg2`: an address may also be the sum of two registers (-1: one)
		bool address(Node *n, View *w, int *reg, int64_t *off, int *reg2) {
			*reg2 = -1;
			if (n->k[0]->t != N::Id || f_.index.count(n->k[0]->s)) return false;
			auto it = m_.views_.find(n->k[0]->s);
			if (it == m_.views_.end()) return false;
			*w = it->second;
			Node *i = n->k[1];
			const int shift = w->size == 8 ? 3 : w->size == 4 ? 2 : w->size == 2 ? 1 : 0;
			*off = 0;
			if (w->scratch) {
				if (const Node *c = num_of(i)) { *reg = zero(); *off = (int64_t)c->num * w->size; return *off >= 0 && *off + w->size <= 8; }
				Val v = expr(i);
				const int r = as_int(v);
				const int t = temp();
				emit(I_SHL, t, r, kint(shift));
				*reg = t;
				return true;
			}
			if (const Node *c = num_of(i)) { *reg = zero(); *off = (int64_t)c->num * w->size; return *off >= 0 && *off < 0x7fffffff; }
			Node *a = i;
			if (shift) {
				if (i->t == N::Bin && i->op == Op::Shr && num_of(i->k[1]) && i->k[1]->num == shift) a = i->k[0];
				else { // plain element index
					const int r = int32(i);
					const int t = temp();
					emit(I_SHL, t, r, kint(shift));
					*reg = t;
					return true;
				}
			}
			for (int guard = 0; guard < 8; guard++) { // constant parts
				if (a->t == N::Bin && a->op == Op::Or && is_zero(a->k[1])) a = a->k[0];
				else if (a->t == N::Bin && a->op == Op::Or && is_zero(a->k[0])) a = a->k[1];
				else if (a->t == N::Bin && a->op == Op::Add && num_of(a->k[0]) && type_int(a->k[0]) && type_int(a->k[1])) { *off += (int64_t)a->k[0]->num; a = a->k[1]; }
				else if (a->t == N::Bin && a->op == Op::Add && num_of(a->k[1]) && type_int(a->k[1]) && type_int(a->k[0])) { *off += (int64_t)a->k[1]->num; a = a->k[0]; }
				else break;
			}
			*off = (int32_t)(uint32_t)(uint64_t)*off;
			if (num_of(a)) { *reg = kint((int64_t)a->num); return true; }
			if (a->t == N::Bin && a->op == Op::Add && type_int(a->k[0]) && type_int(a->k[1])) {
				Val x = keep(expr(a->k[0]), a->k[1]);
				Val y = expr(a->k[1]);
				if (shift == 2 && (w->flt || w->sgn)) { *reg = x.r; *reg2 = y.r; return true; }
				const int t = temp();
				emit(I_ADD, t, x.r, y.r);
				*reg = t;
				return true;
			}
			*reg = as_int(expr(a));
			return true;
		}
		bool type_int(Node *n) { return is_int(m_.type(n, f_)); }

		void one_register(int *reg, int *reg2) {
			if (*reg2 < 0) return;
			const int t = temp();
			emit(I_ADD, t, *reg, *reg2);
			*reg = t;
			*reg2 = -1;
		}
		void store(const View &w, int reg, int64_t off, Val v, int reg2) {
			I op;
			int r;
			if (w.flt) { r = as_dbl(v); op = w.scratch ? (w.size == 4 ? I_SSTF : I_SSTD) : (w.size == 4 ? I_STF : I_STD); }
			else {
				r = as_int(v); // integers are truncated by the store
				if (w.scratch) { if (w.size != 4) { ok_ = false; return; } op = I_SST32; }
				else op = w.size == 1 ? I_ST8 : w.size == 2 ? I_ST16 : I_ST32;
			}
			if (reg2 >= 0 && op == I_STF) { emit(I_STFX, r, reg, reg2, off); return; }
			one_register(&reg, &reg2);
			emit(op, r, reg, 0, off);
		}
		Val load(const View &w, int reg, int64_t off, int reg2) {
			const int d = temp();
			if (w.scratch) {
				if (!w.flt && (w.size != 4 || !w.sgn)) return bad();
				emit(w.flt ? (w.size == 4 ? I_SLDF : I_SLDD) : I_SLD32, d, reg, 0, off);
			} else if (reg2 >= 0) emit(w.flt ? I_LDFX : I_LD32X, d, reg, reg2, off);
			else if (w.flt) emit(w.size == 4 ? I_LDF : I_LDD, d, reg, 0, off);
			else emit(w.size == 1 ? (w.sgn ? I_LD8 : I_LD8U) : w.size == 2 ? (w.sgn ? I_LD16 : I_LD16U) : (w.sgn ? I_LD32 : I_LD32U), d, reg, 0, off);
			return {d, w.flt ? TyDbl : w.size < 4 || w.sgn ? TyI32 : TyInt};
		}

		Val arith(Op op, Val a, Val b) {
			const int d = temp();
			const bool dbl = a.t == TyDbl || b.t == TyDbl;
			switch (op) {
			case Op::Add: case Op::Sub:
				if (dbl) { const int x = as_dbl(a), y = as_dbl(b); emit(op == Op::Add ? I_DADD : I_DSUB, d, x, y); return {d, TyDbl}; }
				emit(op == Op::Add ? I_ADD : I_SUB, d, a.r, b.r);
				return {d, TyInt};
			case Op::Mul: case Op::Div: { const int x = as_dbl(a), y = as_dbl(b); emit(op == Op::Mul ? I_DMUL : I_DDIV, d, x, y); return {d, TyDbl}; }
			case Op::Mod:
				if (dbl) { const int x = as_dbl(a), y = as_dbl(b); emit(I_DMOD, d, x, y); return {d, TyDbl}; }
				emit(I_MODI, d, a.r, b.r);
				return {d, TyInt};
			case Op::And: case Op::Or: case Op::Xor: case Op::Shl: case Op::Shr: case Op::Ushr: {
				const int x = as_int(a), y = as_int(b);
				emit(op == Op::And ? I_AND : op == Op::Or ? I_OR : op == Op::Xor ? I_XOR : op == Op::Shl ? I_SHL : op == Op::Shr ? I_SHR : I_USHR, d, x, y);
				return {d, op == Op::Ushr ? TyInt : TyI32};
			}
			case Op::Lt: case Op::Le: case Op::Gt: case Op::Ge: case Op::Eq: case Op::Ne: {
				const int k = (int)op - (int)Op::Lt;
				if (dbl) { const int x = as_dbl(a), y = as_dbl(b); emit((I)(I_LTD + k), d, x, y); }
				else emit((I)(I_LT + k), d, a.r, b.r);
				return {d, TyI32};
			}
			default: return bad();
			}
		}

		void move(int dst, int src) {
			if (dst == src) return;
			// write the last result straight into the local
			if (!is_const(src) && !is_local(src) && is_local(dst) && !f_.code.empty() && src == next_ - 1) {
				Ins &l = f_.code.back();
				if (l.a == src && writes(l.op) && !bound_here()) { l.a = (uint16_t)dst; return; }
			}
			emit(I_MOV, dst, src, 0);
		}
		bool bound_here() const { for (int l : labels_) if (l == (int)f_.code.size()) return true; return false; }
		static bool writes(uint16_t op) {
			return op == I_MOV || (op >= I_ADD && op <= I_LNOTD) || (op >= I_I2D && op <= I_LDD) || (op >= I_SLD32 && op <= I_SLDD) || op == I_LDG;
		}

		Val assign_to(Node *l, Op op, Node *rhs, double step = 0, bool post = false) {
			if (l->t == N::Id) {
				auto it = f_.index.find(l->s);
				const bool loc = it != f_.index.end();
				int g = -1;
				if (!loc) {
					auto gi = m_.global_index_.find(l->s);
					if (gi == m_.global_index_.end()) return bad();
					g = gi->second;
				}
				Val old{0, TyInt};
				if (op != Op::None || post) {
					if (loc) old = {it->second, f_.types[it->second]};
					else { old = {temp(), TyInt}; emit(I_LDG, old.r, 0, 0, g); }
				}
				if (post) { const int t = temp(); emit(I_MOV, t, old.r, 0); old.r = t; }
				Val v;
				if (op == Op::None) v = expr(rhs);
				else {
					Val b;
					if (rhs) { old = keep(old, rhs); b = expr(rhs); }
					else b = {kint((int64_t)step), TyInt};
					v = arith(op, old, b);
				}
				if (loc) {
					const Ty t = f_.types[it->second];
					if (v.t == TyNone) return bad();
					const int r = conv(v, t);
					move(it->second, r);
					return post ? old : Val{it->second, t};
				}
				const int r = v.t == TyDbl ? as_int(v) : v.r;
				emit(I_STG, r, 0, 0, g);
				return post ? old : Val{r, TyInt};
			}
			if (l->t != N::Index) return bad();
			View w;
			int reg, reg2;
			int64_t off;
			if (!address(l, &w, &reg, &off, &reg2)) return bad();
			if (rhs && !is_const(reg) && is_local(reg)) reg = keep({reg, TyInt}, rhs).r;
			if (rhs && reg2 >= 0 && !is_const(reg2) && is_local(reg2)) reg2 = keep({reg2, TyInt}, rhs).r;
			Val old{0, TyInt}, v;
			if (op != Op::None || post) old = load(w, reg, off, reg2);
			if (op == Op::None) v = expr(rhs);
			else v = arith(op, old, rhs ? expr(rhs) : Val{kint((int64_t)step), TyInt});
			if (v.t == TyNone) return bad();
			store(w, reg, off, v, reg2);
			return post ? old : v;
		}

		Val expr(Node *n) {
			if (!ok_ || !n) return bad();
			switch (n->t) {
			case N::Num:
				if (type_int(n)) return {kint((int64_t)n->num), m_.type(n, f_)};
				return {kdbl(n->num), TyDbl};
			case N::Id: {
				auto it = f_.index.find(n->s);
				if (it != f_.index.end()) return {it->second, f_.types[it->second]};
				auto g = m_.global_index_.find(n->s);
				if (g != m_.global_index_.end()) { const int d = temp(); emit(I_LDG, d, 0, 0, g->second); return {d, TyInt}; }
				auto c = m_.constants_.find(n->s);
				if (c != m_.constants_.end()) return {kdbl(c->second), TyDbl};
				return bad();
			}
			case N::Seq: {
				for (size_t i = 0; i + 1 < n->k.size(); i++) effect(n->k[i]);
				return expr(n->k.back());
			}
			case N::Assign: return assign_to(n->k[0], n->op, n->k[1]);
			case N::Pre: return assign_to(n->k[0], n->op, nullptr, 1);
			case N::Post: return assign_to(n->k[0], n->op, nullptr, 1, true);
			case N::Cond: {
				const Ty t = m_.type(n, f_);
				const int d = temp();
				const int l_else = label(), l_end = label();
				cond(n->k[0], l_else, false);
				if (t == TyNone) { // only for its effects
					effect(n->k[1]);
					jump(I_JMP, l_end);
					bind(l_else);
					effect(n->k[2]);
					bind(l_end);
					return {zero(), TyNone};
				}
				const int mark = next_;
				{ Val v = expr(n->k[1]); emit(I_MOV, d, v.t == TyNone ? zero() : conv(v, t), 0); }
				next_ = mark;
				jump(I_JMP, l_end);
				bind(l_else);
				{ Val v = expr(n->k[2]); emit(I_MOV, d, v.t == TyNone ? zero() : conv(v, t), 0); }
				next_ = mark;
				bind(l_end);
				return {d, t};
			}
			case N::And: case N::Or: {
				const Ty t = m_.type(n, f_);
				if (t == TyNone || m_.type(n->k[1], f_) == TyNone) { effect(n); return {zero(), TyNone}; }
				const int d = temp();
				const int l_end = label();
				{ Val v = expr(n->k[0]); emit(I_MOV, d, conv(v, t), 0); }
				const bool o = n->t == N::Or;
				jump(t == TyDbl ? (o ? I_JNZD : I_JZD) : (o ? I_JNZ : I_JZ), l_end, d);
				{ Val v = expr(n->k[1]); emit(I_MOV, d, conv(v, t), 0); }
				bind(l_end);
				return {d, t};
			}
			case N::Bin: {
				if (n->op == Op::Or && is_zero(n->k[1])) return {int32(n->k[0]), TyI32};
				if (n->op == Op::Or && is_zero(n->k[0])) return {int32(n->k[1]), TyI32};
				const bool bits = n->op >= Op::And && n->op <= Op::Ushr;
				if (bits) {
					Val a = keep({bits_operand(n->k[0]), TyInt}, n->k[1]);
					const int b = bits_operand(n->k[1]);
					return arith(n->op, a, {b, TyInt});
				}
				Val a = keep(expr(n->k[0]), n->k[1]);
				Val b = expr(n->k[1]);
				if (a.t == TyNone || b.t == TyNone) return bad();
				return arith(n->op, a, b);
			}
			case N::Un: {
				if (n->op == Op::Void) { effect(n->k[0]); return {zero(), TyNone}; }
				if (n->op == Op::BitNot) {
					if (n->k[0]->t == N::Un && n->k[0]->op == Op::BitNot) return {int32(n->k[0]->k[0]), TyI32}; // ~~x
					const int a = int32(n->k[0]);
					const int d = temp();
					emit(I_NOT, d, a, 0);
					return {d, TyI32};
				}
				Val v = expr(n->k[0]);
				if (v.t == TyNone) return bad();
				const int d = temp();
				switch (n->op) {
				case Op::Plus: return {as_dbl(v), TyDbl};
				case Op::Neg: emit(v.t == TyDbl ? I_DNEG : I_NEG, d, v.r, 0); return {d, v.t == TyI32 ? TyInt : v.t};
				case Op::Not: emit(v.t == TyDbl ? I_LNOTD : I_LNOT, d, v.r, 0); return {d, TyI32};
				default: return bad();
				}
			}
			case N::Index: {
				View w;
				int reg, reg2;
				int64_t off;
				if (!address(n, &w, &reg, &off, &reg2)) return bad();
				return load(w, reg, off, reg2);
			}
			case N::Call: return call(n);
			default: return bad();
			}
		}

		// Operands of & | ^ << >>: the operation itself only looks at the low 32 bits
		int bits_operand(Node *n) {
			Val v = expr(n);
			if (v.t == TyNone) return bad().r;
			return as_int(v);
		}

		Val call(Node *n) {
			Node *c = n->k[0];
			const int argc = (int)n->k.size() - 1;
			if (argc > 16) return bad();
			if (c->t == N::Id && !f_.index.count(c->s)) {
				auto it = m_.intrinsics_.find(c->s);
				if (it != m_.intrinsics_.end()) return intrinsic(it->second, n);
			}
			const int id = m_.fn_of(c, f_);
			Val target{0, TyInt};
			if (id < 0) {
				const auto named = c->t == N::Index && c->k[0]->t == N::Id ? m_.tables_.find(c->k[0]->s) : m_.tables_.end();
				if (named != m_.tables_.end() && named->second > 0) { // `pa[x&3]`: x + offset of pa in the table
					Node *sum = m_.ast_.make(N::Bin);
					sum->op = Op::Add;
					Node *off = m_.ast_.make(N::Num);
					off->num = named->second;
					sum->k = {c->k[1], off};
					c->k[1] = sum;
					c->k[0]->s = m_.table_name_;
				}
				if (c->t != N::Index || c->k[0]->t != N::Id ||
				    (c->k[0]->s != m_.table_name_ && named == m_.tables_.end())) { // an import
					for (int i = 1; i <= argc; i++) expr(n->k[i]);
					emit(I_TRAP, 0, 0, 0);
					return {zero(), TyInt};
				}
				target = {as_int(expr(c->k[1])), TyInt};
				for (int i = 1; i <= argc; i++) target = keep(target, n->k[i]);
			}
			Val v[16];
			for (int i = 0; i < argc; i++) {
				v[i] = expr(n->k[i + 1]);
				if (!ok_ || v[i].t == TyNone) return bad();
				for (int j = i + 1; j < argc; j++) v[i] = keep(v[i], n->k[j + 1]);
			}
			const int d = temp();
			if (id >= 0) {
				const Function &g = *m_.fns_[id];
				int regs[16];
				for (int i = 0; i < argc && i < g.params; i++) regs[i] = conv(v[i], g.types[i]);
				for (int i = 0; i < argc && i < g.params; i++) emit(I_ARG, i, regs[i], 0);
				for (int i = argc; i < g.params; i++) emit(I_ARG, i, zero(), 0);
				emit(I_CALL, d, 0, 0, id);
				return {d, g.ret};
			}
			uint32_t mask = 0;
			for (int i = 0; i < argc; i++) {
				if (v[i].t == TyDbl) mask |= 1u << i;
				emit(I_ARG, i, v[i].r, 0);
			}
			emit(I_CALLI, d, target.r, argc, (int64_t)mask);
			return {d, TyInt};
		}

		Val intrinsic(std::string_view name, Node *n) {
			const int argc = (int)n->k.size() - 1;
			if (name == "fround" && argc == 1) {
				Node *a = n->k[1];
				if (a->t == N::Num) return {kdbl((double)(float)a->num), TyDbl};
				if (a->t == N::Bin && (a->op == Op::Add || a->op == Op::Sub || a->op == Op::Mul || a->op == Op::Div) && m_.type(a, f_) == TyDbl) {
					Val x = keep(expr(a->k[0]), a->k[1]);
					Val y = expr(a->k[1]);
					if (x.t == TyNone || y.t == TyNone) return bad();
					const int p = as_dbl(x), q = as_dbl(y), d = temp();
					emit(a->op == Op::Add ? I_FADD : a->op == Op::Sub ? I_FSUB : a->op == Op::Mul ? I_FMUL : I_FDIV, d, p, q);
					return {d, TyDbl};
				}
				Val v = expr(a);
				if (v.t == TyNone) return bad();
				const int p = as_dbl(v), d = temp();
				emit(I_FROUND, d, p, 0);
				return {d, TyDbl};
			}
			if (argc == 2 && name == "imul") {
				Val a = keep(expr(n->k[1]), n->k[2]);
				Val b = expr(n->k[2]);
				const int x = as_int(a), y = as_int(b), d = temp();
				emit(I_IMUL, d, x, y);
				return {d, TyI32};
			}
			if (argc == 1 && name == "clz32") {
				const int x = as_int(expr(n->k[1])), d = temp();
				emit(I_CLZ, d, x, 0);
				return {d, TyI32};
			}
			if (argc == 2 && (name == "min" || name == "max")) {
				Val a = keep(expr(n->k[1]), n->k[2]);
				Val b = expr(n->k[2]);
				const int x = as_dbl(a), y = as_dbl(b), d = temp();
				emit(name == "min" ? I_DMIN : I_DMAX, d, x, y);
				return {d, TyDbl};
			}
			if (argc == 2 && (name == "atan2" || name == "pow")) {
				Val a = keep(expr(n->k[1]), n->k[2]);
				Val b = expr(n->k[2]);
				if (a.t == TyNone || b.t == TyNone) return bad();
				const int x = as_dbl(a), y = as_dbl(b), d = temp();
				emit(I_DMATH2, d, x, y, name == "atan2" ? 0 : 1);
				return {d, TyDbl};
			}
			if (argc == 1 && math1_index(name) >= 0) {
				Val a = expr(n->k[1]);
				if (a.t == TyNone) return bad();
				const int x = as_dbl(a), d = temp();
				emit(I_DMATH1, d, x, 0, math1_index(name));
				return {d, TyDbl};
			}
			if (argc == 1) {
				I op;
				if (name == "abs") op = I_DABS;
				else if (name == "floor") op = I_DFLOOR;
				else if (name == "ceil") op = I_DCEIL;
				else if (name == "sqrt") op = I_DSQRT;
				else return bad();
				const int x = as_dbl(expr(n->k[1])), d = temp();
				emit(op, d, x, 0);
				return {d, TyDbl};
			}
			return bad();
		}

		// Jump to `l` if the truth value of `n` is `when`
		void cond(Node *n, int l, bool when) {
			if (!ok_) return;
			const int mark = next_;
			if (n->t == N::Un && n->op == Op::Not) { cond(n->k[0], l, !when); return; }
			if (n->t == N::Seq) {
				for (size_t i = 0; i + 1 < n->k.size(); i++) effect(n->k[i]);
				cond(n->k.back(), l, when);
				return;
			}
			if (n->t == N::And || n->t == N::Or) {
				const bool o = n->t == N::Or;
				if (o == when) { cond(n->k[0], l, when); cond(n->k[1], l, when); }
				else {
					const int skip = label();
					cond(n->k[0], skip, !when);
					cond(n->k[1], l, when);
					bind(skip);
				}
				return;
			}
			if (n->t == N::Bin && n->op >= Op::Lt && n->op <= Op::Ne) {
				Val a = keep(expr(n->k[0]), n->k[1]);
				Val b = expr(n->k[1]);
				if (a.t == TyNone || b.t == TyNone) { bad(); return; }
				const int k = (int)n->op - (int)Op::Lt; // Lt Le Gt Ge Eq Ne
				if (a.t == TyDbl || b.t == TyDbl) {
					const int x = as_dbl(a), y = as_dbl(b);
					I op;
					if (when) op = (I)(I_JLTD + k);
					else if (k < 4) op = (I)(I_JNLTD + k); // not (a < b), also for NaN
					else op = k == 4 ? I_JNED : I_JEQD;
					jump(op, l, x, y);
				} else {
					static const int inverse[] = {3, 2, 1, 0, 5, 4};
					jump((I)(I_JLT + (when ? k : inverse[k])), l, a.r, b.r);
				}
				next_ = mark;
				return;
			}
			Val v = expr(n);
			if (v.t == TyNone) { bad(); return; }
			jump(v.t == TyDbl ? (when ? I_JNZD : I_JZD) : (when ? I_JNZ : I_JZ), l, v.r);
			next_ = mark;
		}

		// Expression whose value is not used
		void effect(Node *n) {
			const int mark = next_;
			if (n->t == N::And || n->t == N::Or) {
				const int skip = label();
				cond(n->k[0], skip, n->t == N::Or);
				effect(n->k[1]);
				bind(skip);
			} else if (n->t == N::Cond) {
				const int l_else = label(), l_end = label();
				cond(n->k[0], l_else, false);
				effect(n->k[1]);
				jump(I_JMP, l_end);
				bind(l_else);
				effect(n->k[2]);
				bind(l_end);
			} else if (n->t == N::Seq) {
				for (Node *c : n->k) effect(c);
			} else if (n->t == N::Un && (n->op == Op::Void || n->op == Op::Not)) {
				effect(n->k[0]);
			} else if (n->t == N::Post) {
				assign_to(n->k[0], n->op, nullptr, 1);
			} else if (n->t != N::Num) {
				expr(n);
			}
			next_ = mark;
		}

		void loop(Node *init, Node *c, Node *step, Node *body, bool test_first, std::string_view name) {
			if (init) stmt(init);
			const int top = label(), cont = label(), end = label();
			if (test_first && c) cond(c, end, false);
			bind(top);
			jumps_.push_back({name, end, cont, true, false});
			stmt(body);
			jumps_.pop_back();
			bind(cont);
			if (step) effect(step);
			if (c) cond(c, top, true);
			else jump(I_JMP, top);
			bind(end);
		}

		void stmt(Node *n) {
			if (!n || !ok_) return;
			const std::string_view name = pending_label_;
			pending_label_ = {};
			switch (n->t) {
			case N::Empty: break;
			case N::Block:
				if (!name.empty()) { labeled(n, name); break; }
				for (Node *s : n->k) stmt(s);
				break;
			case N::Var:
				for (Node *a : n->k) if (a->k[1]) { const int mark = next_; assign_to(a->k[0], Op::None, a->k[1]); next_ = mark; }
				break;
			case N::Expr: effect(n->k[0]); break;
			case N::If: {
				if (!name.empty()) { labeled(n, name); break; }
				const int l_else = label();
				cond(n->k[0], l_else, false);
				stmt(n->k[1]);
				if (n->k[2]) {
					const int l_end = label();
					jump(I_JMP, l_end);
					bind(l_else);
					stmt(n->k[2]);
					bind(l_end);
				} else bind(l_else);
				break;
			}
			case N::For: loop(n->k[0], n->k[1], n->k[2], n->k[3], true, name); break;
			case N::While: loop(nullptr, n->k[0], nullptr, n->k[1], true, name); break;
			case N::DoWhile: loop(nullptr, n->k[1], nullptr, n->k[0], false, name); break;
			case N::Switch: {
				const int mark = next_;
				Val v = expr(n->k[0]);
				if (!is_int(v.t)) { bad(); break; }
				{ const int t = temp(); emit(I_MOV, t, v.r, 0); v.r = t; }
				const int end = label();
				std::vector<int> ls;
				int def = end;
				for (size_t i = 1; i < n->k.size(); i++) {
					ls.push_back(label());
					Node *c = n->k[i]->k[0];
					if (!c) { def = ls.back(); continue; }
					if (c->t != N::Num || !type_int(c)) { bad(); return; }
					jump(I_JEQ, ls.back(), v.r, kint((int64_t)c->num));
				}
				jump(I_JMP, def);
				next_ = mark;
				jumps_.push_back({name, end, -1, false, true});
				for (size_t i = 1; i < n->k.size(); i++) {
					bind(ls[i - 1]);
					for (size_t j = 1; j < n->k[i]->k.size(); j++) stmt(n->k[i]->k[j]);
				}
				jumps_.pop_back();
				bind(end);
				break;
			}
			case N::Label:
				pending_label_ = n->s;
				if (n->k[0]->t != N::For && n->k[0]->t != N::While && n->k[0]->t != N::DoWhile && n->k[0]->t != N::Switch) {
					pending_label_ = {};
					labeled(n->k[0], n->s);
				} else stmt(n->k[0]);
				pending_label_ = {};
				break;
			case N::Break: case N::Continue: {
				const bool brk = n->t == N::Break;
				for (size_t i = jumps_.size(); i-- > 0;) {
					const Jump &j = jumps_[i];
					if (n->s.empty() ? (brk ? j.loop || j.sw : j.loop) : j.label == n->s) {
						if (!brk && !j.loop) break;
						jump(I_JMP, brk ? j.brk : j.cont);
						return;
					}
				}
				bad();
				break;
			}
			case N::Return: {
				const int mark = next_;
				int r = zero();
				if (n->k[0]) {
					if (f_.ret == TyNone) effect(n->k[0]);
					else {
						Val v = expr(n->k[0]);
						r = v.t == TyNone ? zero() : conv(v, f_.ret);
					}
				}
				emit(I_RET, r, 0, 0);
				next_ = mark;
				break;
			}
			case N::Throw: emit(I_TRAP, 0, 0, 0); break;
			default: bad();
			}
		}
		void labeled(Node *n, std::string_view name) {
			const int end = label();
			jumps_.push_back({name, end, -1, false, false});
			stmt(n);
			jumps_.pop_back();
			bind(end);
		}
	};

	// --------------------------------------------------------------------------------------------- interpreter
	bool run(Function &fn, Reg *R, uint8_t *mem, uint32_t size, Reg *result, int depth) {
		if (depth > 200 || R + fn.nregs + 16 > stack_.data() + stack_.size()) return false;
		for (int i = fn.params; i < (int)fn.locals.size(); i++) R[i].i = 0;
		if (!fn.consts.empty()) memcpy(R + fn.const_base, fn.consts.data(), fn.consts.size() * sizeof(Reg));
		Reg *const out = R + fn.nregs;
		const Ins *p = fn.code.data();
		static const void *const dispatch[] = {
#define X(n) &&L_##n,
			NX_ASMJS_OPS(X)
#undef X
		};
#define GO goto *dispatch[p->op]
#define NEXT do { p++; GO; } while (0)
#define A R[p->a]
#define B R[p->b]
#define C R[p->c]
#define OP(n, code) L_##n: { code; } NEXT;
#define BR(n, test) L_##n: if (test) { p += p->imm; GO; } NEXT;
		// Index of element = address >> shift, so the low bits are ignored; out of bounds is `undefined` in JS: trap
#define ADDR(bytes) const uint32_t ad = ((uint32_t)B.i + (uint32_t)p->imm) & ~(uint32_t)((bytes) - 1); if (ad > size - (bytes)) return false;
		if (size < 8) return false;
		GO;
		L_TRAP: return false;
		OP(MOV, A = B)
		L_JMP: p += p->imm; GO;
		BR(JZ, A.i == 0)
		BR(JNZ, A.i != 0)
		BR(JZD, A.d == 0 || A.d != A.d)
		BR(JNZD, A.d != 0 && A.d == A.d)
		OP(ADD, A.i = B.i + C.i)
		OP(SUB, A.i = B.i - C.i)
		OP(NEG, A.i = -B.i)
		OP(ADD32, A.i = (int32_t)((uint32_t)B.i + (uint32_t)C.i))
		OP(SUB32, A.i = (int32_t)((uint32_t)B.i - (uint32_t)C.i))
		OP(TOI32, A.i = (int32_t)B.i)
		OP(AND, A.i = (int32_t)B.i & (int32_t)C.i)
		OP(OR, A.i = (int32_t)B.i | (int32_t)C.i)
		OP(XOR, A.i = (int32_t)B.i ^ (int32_t)C.i)
		OP(NOT, A.i = ~(int32_t)B.i)
		OP(SHL, A.i = (int32_t)((uint32_t)B.i << ((uint32_t)C.i & 31)))
		OP(SHR, A.i = (int32_t)B.i >> ((uint32_t)C.i & 31))
		OP(USHR, A.i = (int64_t)((uint32_t)B.i >> ((uint32_t)C.i & 31)))
		OP(IMUL, A.i = (int32_t)((uint32_t)B.i * (uint32_t)C.i))
		OP(CLZ, A.i = (uint32_t)B.i ? __builtin_clz((uint32_t)B.i) : 32)
		OP(MODI, if (C.i == 0) return false; A.i = (B.i == INT64_MIN && C.i == -1) ? 0 : (B.i % C.i))
		OP(LT, A.i = B.i < C.i)
		OP(LE, A.i = B.i <= C.i)
		OP(GT, A.i = B.i > C.i)
		OP(GE, A.i = B.i >= C.i)
		OP(EQ, A.i = B.i == C.i)
		OP(NE, A.i = B.i != C.i)
		OP(LNOT, A.i = B.i == 0)
		OP(LTD, A.i = B.d < C.d)
		OP(LED, A.i = B.d <= C.d)
		OP(GTD, A.i = B.d > C.d)
		OP(GED, A.i = B.d >= C.d)
		OP(EQD, A.i = B.d == C.d)
		OP(NED, A.i = B.d != C.d)
		OP(LNOTD, A.i = B.d == 0 || B.d != B.d)
		BR(JLT, A.i < B.i)
		BR(JLE, A.i <= B.i)
		BR(JGT, A.i > B.i)
		BR(JGE, A.i >= B.i)
		BR(JEQ, A.i == B.i)
		BR(JNE, A.i != B.i)
		BR(JLTD, A.d < B.d)
		BR(JLED, A.d <= B.d)
		BR(JGTD, A.d > B.d)
		BR(JGED, A.d >= B.d)
		BR(JEQD, A.d == B.d)
		BR(JNED, A.d != B.d)
		BR(JNLTD, !(A.d < B.d))
		BR(JNLED, !(A.d <= B.d))
		BR(JNGTD, !(A.d > B.d))
		BR(JNGED, !(A.d >= B.d))
		OP(I2D, A.d = (double)B.i)
		OP(D2I, A.i = to_int32(B.d))
		OP(FROUND, A.d = (double)(float)B.d)
		OP(DADD, A.d = B.d + C.d)
		OP(DSUB, A.d = B.d - C.d)
		OP(DMUL, A.d = B.d * C.d)
		OP(DDIV, A.d = B.d / C.d)
		OP(DMOD, A.d = fmod(B.d, C.d))
		OP(DNEG, A.d = -B.d)
		OP(DABS, A.d = fabs(B.d))
		OP(DMIN, const double x = B.d; const double y = C.d; A.d = x != x ? x : y != y ? y : x < y ? x : y < x ? y : signbit(x) ? x : y)
		OP(DMAX, const double x = B.d; const double y = C.d; A.d = x != x ? x : y != y ? y : x > y ? x : y > x ? y : signbit(x) ? y : x)
		OP(DFLOOR, A.d = floor(B.d))
		OP(DCEIL, A.d = ceil(B.d))
		OP(DSQRT, A.d = sqrt(B.d))
		OP(DMATH1, A.d = math1((int)p->imm, B.d))
		OP(DMATH2, A.d = math2((int)p->imm, B.d, C.d))
		OP(FADD, A.d = (double)(float)(B.d + C.d))
		OP(FSUB, A.d = (double)(float)(B.d - C.d))
		OP(FMUL, A.d = (double)(float)(B.d * C.d))
		OP(FDIV, A.d = (double)(float)(B.d / C.d))
		// two registers
#define ADDRX(bytes) const uint32_t ad = ((uint32_t)B.i + (uint32_t)C.i + (uint32_t)p->imm) & ~(uint32_t)((bytes) - 1); if (ad > size - (bytes)) return false;
		OP(LDFX, ADDRX(4) float v; memcpy(&v, mem + ad, 4); A.d = v)
		OP(LD32X, ADDRX(4) int32_t v; memcpy(&v, mem + ad, 4); A.i = v)
		OP(STFX, ADDRX(4) const float v = (float)A.d; memcpy(mem + ad, &v, 4))
		OP(LD8, ADDR(1) A.i = (int8_t)mem[ad])
		OP(LD8U, ADDR(1) A.i = mem[ad])
		OP(LD16, ADDR(2) int16_t v; memcpy(&v, mem + ad, 2); A.i = v)
		OP(LD16U, ADDR(2) uint16_t v; memcpy(&v, mem + ad, 2); A.i = v)
		OP(LD32, ADDR(4) int32_t v; memcpy(&v, mem + ad, 4); A.i = v)
		OP(LD32U, ADDR(4) uint32_t v; memcpy(&v, mem + ad, 4); A.i = v)
		OP(LDF, ADDR(4) float v; memcpy(&v, mem + ad, 4); A.d = v)
		OP(LDD, ADDR(8) double v; memcpy(&v, mem + ad, 8); A.d = v)
		OP(ST8, ADDR(1) mem[ad] = (uint8_t)A.i)
		OP(ST16, ADDR(2) const uint16_t v = (uint16_t)A.i; memcpy(mem + ad, &v, 2))
		OP(ST32, ADDR(4) const uint32_t v = (uint32_t)A.i; memcpy(mem + ad, &v, 4))
		OP(STF, ADDR(4) const float v = (float)A.d; memcpy(mem + ad, &v, 4))
		OP(STD, ADDR(8) const double v = A.d; memcpy(mem + ad, &v, 8))
#define SADDR(bytes) const uint64_t ad = (uint64_t)(B.i + p->imm); if (ad > 8 - (bytes)) return false; uint8_t *const sm = (uint8_t *)&scratch_mem_ + ad;
		OP(SLD32, SADDR(4) int32_t v; memcpy(&v, sm, 4); A.i = v)
		OP(SLDF, SADDR(4) float v; memcpy(&v, sm, 4); A.d = v)
		OP(SLDD, SADDR(8) double v; memcpy(&v, sm, 8); A.d = v)
		OP(SST32, SADDR(4) const int32_t v = (int32_t)A.i; memcpy(sm, &v, 4))
		OP(SSTF, SADDR(4) const float v = (float)A.d; memcpy(sm, &v, 4))
		OP(SSTD, SADDR(8) const double v = A.d; memcpy(sm, &v, 8))
		OP(LDG, A.i = (int64_t)global_values_[p->imm])
		OP(STG, global_values_[p->imm] = (double)A.i)
		OP(ARG, out[p->a] = B)
		L_CALL: {
			Reg r;
			r.i = 0;
			if (!run(compiled((int)p->imm), out, mem, size, &r, depth + 1)) return false;
			A = r;
		}
		NEXT;
		L_CALLI: {
			const int64_t i = B.i;
			if (i < 0 || i >= (int64_t)table_.size() || table_[i] < 0) return false;
			Function &g = compiled(table_[i]);
			if (g.params != (int)p->c || g.dmask != (uint32_t)p->imm || g.ret == TyDbl) return false;
			Reg r;
			r.i = 0;
			if (!run(g, out, mem, size, &r, depth + 1)) return false;
			A = r;
		}
		NEXT;
		L_RET:
		*result = A;
		return true;
#undef GO
#undef NEXT
#undef A
#undef B
#undef C
#undef OP
#undef BR
#undef ADDR
#undef ADDRX
#undef SADDR
	}
};

} // namespace nx_asmjs
