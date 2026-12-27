
# [switch2-preload-compat-v2]
# Appended to romfs:/preload/win32api_stub.rb by scripts/patch-mkxpz-switch2.py.

# --- Structured MKXP-Z diagnostic summary written to sdmc:/switch/SW2RPGMGL/log/mkxpz.log at boot
begin
	module SW2Diag
		VERSION = "0.5.1"
		RGSS_NAMES = {
			1 => "RPG Maker XP (RGSS1)",
			2 => "RPG Maker VX (RGSS2)",
			3 => "RPG Maker VX Ace (RGSS3)",
		}

		def self.utf8(s)
			s.to_s.dup.force_encoding(Encoding::UTF_8).scrub("?")
		end

		def self.emit
			cwd = utf8(Dir.pwd)
			folder = utf8(File.basename(cwd))
			ini_path = %w[Game.ini game.ini].map { |n| File.join(cwd, n) }.find { |p| File.file?(p) }
			ini_fields = {}
			if ini_path
				raw_ini = File.binread(ini_path) rescue ""
				utf8(raw_ini).each_line do |ln|
					if ln =~ /\A\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*\z/
						ini_fields[$1.downcase] = $2
					end
				end
			end

			rgss = if defined?(::RGSS_VERSION)
				3
			elsif ini_fields["library"].to_s =~ /rgss3/i || File.file?(File.join(cwd, "Game.rgss3a")) || File.file?(File.join(cwd, "Data/Scripts.rvdata2"))
				3
			elsif ini_fields["library"].to_s =~ /rgss2/i || File.file?(File.join(cwd, "Game.rgss2a")) || File.file?(File.join(cwd, "Data/Scripts.rvdata"))
				2
			elsif ini_fields["library"].to_s =~ /rgss1/i || File.file?(File.join(cwd, "Game.rgssad")) || File.file?(File.join(cwd, "Data/Scripts.rxdata"))
				1
			else
				defined?(RPG::Cache) ? 1 : 2
			end

			title = (System.game_title rescue "").to_s.strip
			title = ini_fields["title"].to_s.strip if title.empty?
			title = folder if title.empty?

			archives = []
			(Dir.entries(cwd) rescue []).sort.each do |e|
				next unless e =~ /\.(rgss3a|rgss2a|rgssad|enc)\z/i
				sz = (File.size(File.join(cwd, e)) rescue 0) / (1024.0 * 1024.0)
				archives << format("%s (%.1f MiB)", utf8(e), sz)
			end
			unpacked_scripts = %w[Data/Scripts.rvdata2 Data/Scripts.rvdata Data/Scripts.rxdata Data/xScripts.rxdata].select do |rel|
				File.file?(File.join(cwd, rel))
			end
			essentials = File.file?(File.join(cwd, "Data/PluginScripts.rxdata")) || File.directory?(File.join(cwd, "PBS"))
			enc_summary = if !archives.empty?
				"Encrypted RGSS Archive [#{archives.join(', ')}]" + (unpacked_scripts.empty? ? "" : " + unpacked [#{unpacked_scripts.join(', ')}]")
			elsif !unpacked_scripts.empty?
				"Unencrypted (#{unpacked_scripts.join(', ')})"
			else
				"Custom / Unknown (scripts=#{ini_fields['scripts'] || 'default'})"
			end

			dlls = []
			[cwd, File.join(cwd, "System")].each do |d|
				next unless File.directory?(d)
				(Dir.entries(d) rescue []).each do |f|
					dlls << utf8(f) if f =~ /\.dll\z/i
				end
			end
			dlls.uniq!

			rtps = %w[
				sdmc:/switch/SW2RPGMGL/RPGVXAce
				sdmc:/switch/SW2RPGMGL/rtp-vxace
				sdmc:/switch/SW2RPGMGL/rtp-vx
				sdmc:/switch/SW2RPGMGL/rtp-xp
			].select { |p| File.directory?(p) }
			ini_rtps = ini_fields.select { |k, v| k.start_with?("rtp") && !v.empty? }.values
			# the VX Ace RTP is mounted for VX Ace games only (or a Game.ini that names it)
			unless rgss.to_i >= 3 || ini_rtps.any? { |v| v =~ /vxace/i }
				rtps.reject! { |p| p =~ /vxace/i }
			end

			saves = 0
			[cwd, File.join(cwd, "Save"), File.join(cwd, "save")].each do |sd|
				next unless File.directory?(sd)
				(Dir.entries(sd) rescue []).each do |f|
					saves += 1 if f =~ /\Asave.*\.(rvdata2|rvdata|rxdata)\z/i
				end
			end

			jp_map_count = 0
			jp_map_path = File.join(cwd, "_jp_map.txt")
			if File.file?(jp_map_path)
				(File.readlines(jp_map_path) rescue []).each { |l| jp_map_count += 1 if l.include?("\t") && !l.lstrip.start_with?("#") }
			end

			gw = (Graphics.width rescue "?")
			gh = (Graphics.height rescue "?")
			fps = (Graphics.frame_rate rescue "?")
			mkxp_cfg = %w[mkxp.json mkxp.conf].select { |n| File.file?(File.join(cwd, n)) }

			div = "=" * 72
			puts div
			puts "SW2RPGMGL v#{VERSION} — MKXP-Z Engine (mkxpz.log)"
			puts div
			puts "Time:         #{Time.now.utc.iso8601 rescue Time.now.to_s}"
			puts "Log File:     sdmc:/switch/SW2RPGMGL/log/mkxpz.log"
			puts "Game Title:   #{utf8(title)}"
			puts "Folder/Path:  #{folder}  (#{cwd})"
			puts "Engine:       #{RGSS_NAMES[rgss] || 'RGSS'}  |  Ruby #{RUBY_VERSION} (#{RUBY_PLATFORM})" +
			     (essentials ? "  |  Pokemon Essentials detected" : "")
			puts "Game.ini:     library=#{ini_fields['library'] || '(none)'}  |  scripts=#{ini_fields['scripts'] || '(default)'}" +
			     (ini_rtps.empty? ? "" : "  |  rtp=#{ini_rtps.join(', ')}")
			puts "Encryption:   #{enc_summary}"
			puts "Graphics:     #{gw}x#{gh} @ #{fps} Hz  |  GLES3 / OunceVK"
			puts "Mounted RTPs: #{rtps.empty? ? '(none on SD)' : rtps.join(', ')}"
			puts "Saves/Config: #{saves} save file(s)" +
			     (mkxp_cfg.empty? ? "" : "  |  config=[#{mkxp_cfg.join(', ')}]") +
			     (jp_map_count > 0 ? "  |  _jp_map.txt=#{jp_map_count} files" : "") +
			     (dlls.empty? ? "" : "  |  DLLs=[#{dlls.sort.join(', ')}]")
			puts "-" * 72
			$stdout.flush rescue nil
		end
	end
	SW2Diag.emit
rescue StandardError => e
	puts "[SW2Diag] warning: #{e.class}: #{e.message}" rescue nil
end

# --- Ruby 1.8 Thread.critical (removed in 1.9; used by weak-reference bitmap caches, e.g. Pokemon
#     Essentials' BitmapCache). mkxp-z threads are cooperative here, so a plain flag is equivalent.
class Thread
	class << self
		def critical; @__sw2_critical || false; end unless method_defined?(:critical)
		def critical=(v); @__sw2_critical = v; end unless method_defined?(:critical=)
	end
end

# --- Windows path separators: scripts build paths like "#{dir}\\Save1.rxdata". '\' is not a valid
#     filename character on the SD card (FAT32/exFAT), so translate it for Ruby's file APIs.
module SW2PathFix
	def self.fix(p)
		(p.is_a?(String) && p.include?("\\")) ? p.tr("\\", "/") : p
	end

	# Dir.glob: an escaped bracket stays one (Hylics: "Parallaxes/" + name + '\[*\].png')
	def self.fix_glob(p)
		return p.map { |x| fix_glob(x) } if p.is_a?(Array)
		(p.is_a?(String) && p.include?("\\")) ? p.gsub(/\\(?![\[\]{}])/, "/") : p
	end

	OPENERS = [:open, :new].freeze

	# Windows lets a file be opened for writing twice (To the Moon: File.new(f, "w") immediately followed
	# by open(f, "wb") without closing the first handle); the Switch SD card driver answers EIO.
	# Close this process's other handles to that path and retry once.
	def self.with_reopen(path, mode)
		yield
	rescue Errno::EIO, Errno::EACCES, Errno::EBUSY
		raise unless path.is_a?(String) && mode.to_s =~ /[wa+]/
		release_handles(path)
		yield
	end

	def self.release_handles(path)
		ObjectSpace.each_object(File) do |f|
			begin
				f.close if !f.closed? && f.path == path
			rescue StandardError
			end
		end
	end

	def self.wrap(target, names, all_args = false)
		mod = Module.new do
			names.each do |m|
				next unless target.respond_to?(m)
				reopen = OPENERS.include?(m)
				define_method(m) do |*a, **k, &b|
					if all_args
						a = a.map { |x| SW2PathFix.fix(x) }
					elsif !a.empty?
						a[0] = (m == :glob || m == :[]) ? SW2PathFix.fix_glob(a[0]) : SW2PathFix.fix(a[0])
					end
					if reopen
						SW2PathFix.with_reopen(a[0], a[1] || k[:mode]) { k.empty? ? super(*a, &b) : super(*a, **k, &b) }
					else
						k.empty? ? super(*a, &b) : super(*a, **k, &b)
					end
				end
			end
		end
		target.singleton_class.prepend(mod)
	end
end
[File, Dir, FileTest].each do |c|
	c.singleton_class.send(:alias_method, :exists?, :exist?) if !c.respond_to?(:exists?) && c.respond_to?(:exist?)
end
SW2PathFix.wrap(File, [:open, :new, :exist?, :exists?, :file?, :directory?, :size, :size?, :zero?,
	:readable?, :writable?, :read, :readlines, :binread, :foreach, :mtime, :atime, :ctime, :stat, :lstat,
	:binwrite, :write])
# File.rename onto an existing file: Windows Ruby replaces it, the Switch SD card driver refuses. Pokemon Essentials saves
# to "<save>.temp" and renames it over the old save / backup: only the first save worked (Pokemon Uranium: "Save failed.").
# The old file waits as "<file>.sw2bak" until the new one is in place, and comes back if that fails.
module SW2RenameOver
	def rename(from, to)
		super
	rescue SystemCallError
		src = from.to_s
		dst = to.to_s
		raise if src.casecmp?(dst) || !File.file?(src) || !File.file?(dst)
		bak = "#{dst}.sw2bak"
		File.delete(bak) if File.exist?(bak)
		super(dst, bak)
		begin
			super(src, dst)
		rescue SystemCallError
			super(bak, dst) rescue nil
			raise
		end
		File.delete(bak) rescue nil
		0
	end
end
File.singleton_class.prepend(SW2RenameOver)
SW2PathFix.wrap(File, [:delete, :unlink, :rename, :utime], true)
SW2PathFix.wrap(Dir, [:mkdir, :exist?, :exists?, :entries, :glob, :[], :rmdir, :delete, :unlink, :chdir,
	:foreach, :children, :each_child, :empty?])
SW2PathFix.wrap(FileTest, [:exist?, :exists?, :file?, :directory?, :size, :size?, :zero?])

# --- Custom launcher DLLs that only set environment variables or query fullscreen state.
module Win32API_Impl
	module Utils
		# Freebird Games (To the Moon / Finding Paradise): Utils.dll AVSetEnv exports AV_APPDATA, then
		# "Start Game" does ENV['AV_APPDATA'].rstrip to build the save folder path.
		class AVSetEnv
			def call(args)
				ENV['AV_APPDATA'] = ENV['APPDATA'] || File.join(Dir.pwd, "userdata", "AppData", "Roaming")
				1
			end
		end

		class IsFullScreen
			def call(args)
				1
			end
		end
	end
end

# --- RubyGems is not shipped; scripts that only `require 'rubygems'` (or need Gem::Version) get a stub.
unless defined?(Gem)
	module Gem
		VERSION = "3.3.26"
		def self.win_platform?; false; end
		def self.ruby_version; RUBY_VERSION; end

		class Version
			include Comparable
			def self.correct?(v)
				!!(v.to_s =~ /\A\s*[0-9]+(?:\.[0-9a-zA-Z]+)*(?:-[0-9A-Za-z.-]+)?\s*\z/)
			end
			def self.create(v); v.is_a?(Version) ? v : new(v); end
			attr_reader :segments
			def initialize(v)
				@version = v.to_s.strip
				@segments = @version.split(/[.-]/).map { |s| s =~ /\A\d+\z/ ? s.to_i : s }
			end
			def <=>(other)
				other = Version.create(other) rescue (return nil)
				a = segments.dup; b = other.segments.dup
				n = [a.size, b.size].max
				a.fill(0, a.size...n); b.fill(0, b.size...n)
				a.zip(b).each do |x, y|
					next if x == y
					return (x.is_a?(Integer) && y.is_a?(Integer)) ? (x <=> y) : (x.to_s <=> y.to_s)
				end
				0
			end
			def to_s; @version; end
			alias version to_s
		end
	end
end
$LOADED_FEATURES << "rubygems.rb" unless $LOADED_FEATURES.any? { |f| f == "rubygems.rb" || f.end_with?("/rubygems.rb") }

# --- Kernel#open / IO.* with Windows '\' paths (To the Moon: open($appPath + "\\music.txt", "wb")).
module Kernel
	alias_method :__sw2_orig_open, :open
	private :__sw2_orig_open
	def open(*a, **k, &b)
		a[0] = SW2PathFix.fix(a[0]) unless a.empty?
		SW2PathFix.with_reopen(a[0], a[1] || k[:mode]) do
			k.empty? ? __sw2_orig_open(*a, &b) : __sw2_orig_open(*a, **k, &b)
		end
	end
	private :open
	module_function :open
end
SW2PathFix.wrap(IO, [:read, :readlines, :foreach, :binread, :sysopen, :write, :binwrite])

# --- Atomic SD-card save writes (.rvdata2 / .rvdata / .rxdata / .sav / Save/ / userdata/):
#     Writes go to "<file>.sw2tmp" + flush + fsync first, then swap via "<file>.sw2bak" -> rename, so a
#     crash, exception in Marshal.dump, or sudden power-off never truncates or corrupts an existing save.
unless defined?(::SW2SafeSave)
	module SW2SafeSave
		SAVE_EXT_RE = /\.(?:rvdata2|rvdata|rxdata|sav|save)\z/i
		SAVE_DIR_RE = %r{(?:\A|/)(?:save|saves|userdata)/}i

		def self.target_path?(path)
			return false unless path.is_a?(String) && !path.empty?
			return false if path.end_with?(".sw2tmp", ".sw2bak", ".sw2old") || path.start_with?("romfs:")
			norm = SW2PathFix.fix(path)
			return false if norm =~ %r{(?:\A|/)Data/Scripts\.}i
			SAVE_EXT_RE.match?(norm) || SAVE_DIR_RE.match?(norm)
		end

		def self.trunc_write_mode?(mode)
			return false if mode.nil?
			if mode.is_a?(Integer)
				return (mode & File::TRUNC) != 0 && (mode & (File::WRONLY | File::RDWR)) != 0
			end
			m = mode.to_s.split(":").first.to_s
			m.start_with?("w")
		end

		def self.commit_tmp(tmp, dst)
			bak = "#{dst}.sw2bak"
			had_prev = File.file?(dst)
			if had_prev
				begin
					File.delete(bak) if File.exist?(bak)
				rescue StandardError
				end
				File.rename(dst, bak)
			end
			begin
				File.rename(tmp, dst)
			rescue StandardError => e
				if had_prev && !File.exist?(dst) && File.exist?(bak)
					File.rename(bak, dst) rescue nil
				end
				raise e
			end
			if had_prev
				File.delete(bak) if File.exist?(bak) rescue nil
			end
		end

		def self.sync(f)
			f.flush
			f.fsync
		rescue StandardError, NotImplementedError
		end

		# The new file is dropped only when the block raised an error. Leaving it with return, break, throw or exit
		# is a finished save, as with the plain File.open.
		def self.atomic_open(path, args, kwargs, &blk)
			dst = SW2PathFix.fix(path)
			tmp = "#{dst}.sw2tmp"
			opened = false
			failed = false
			body = proc do |f|
				opened = true
				begin
					blk.call(f)
				rescue SystemExit
					raise
				rescue Exception
					failed = true
					raise
				ensure
					sync(f) unless failed
				end
			end
			begin
				kwargs.empty? ? File.open(tmp, *args, &body) : File.open(tmp, *args, **kwargs, &body)
			ensure
				if opened && !failed
					commit_tmp(tmp, dst)
				elsif File.exist?(tmp)
					File.delete(tmp) rescue nil
				end
			end
		end

		# f = File.open(path, "wb"); ...; f.close (RPG Maker XP's own save scene): the previous save waits as
		# "<file>.sw2old" until the new one is closed. Still there at the next start: the new one was never finished.
		def self.guarded_open(path)
			dst = SW2PathFix.fix(path)
			old = "#{dst}.sw2old"
			moved = begin
				File.file?(dst) && File.size(dst) > 0 && !File.exist?(old) && File.rename(dst, old)
			rescue StandardError
				false
			end
			return yield unless moved
			begin
				f = yield
			rescue StandardError
				(File.delete(dst) if File.exist?(dst); File.rename(old, dst)) rescue nil
				raise
			end
			f.instance_variable_set(:@sw2_old, old)
			ObjectSpace.define_finalizer(f, drop_old(old)) # a game that never closes it
			f
		end

		def self.drop_old(old)
			proc { File.delete(old) rescue nil }
		end

		def self.closed(f)
			old = f.instance_variable_get(:@sw2_old)
			return unless old
			f.remove_instance_variable(:@sw2_old)
			ObjectSpace.undefine_finalizer(f)
			File.delete(old) rescue nil
		end

		def self.recover_old(full)
			orig = full[0...-7]
			if File.exist?(orig)
				part = "#{orig}.sw2part"
				File.delete(part) if File.exist?(part)
				File.rename(orig, part)
			end
			File.rename(full, orig)
			puts "[saves] restored #{orig} (saving was interrupted)"
		rescue StandardError
		end

		def self.atomic_write_bytes(path, data, binary, kwargs)
			dst = SW2PathFix.fix(path)
			tmp = "#{dst}.sw2tmp"
			mode = kwargs[:mode] || (binary ? "wb" : "w")
			open_kw = kwargs.dup
			open_kw.delete(:mode)
			written = 0
			ok = false
			begin
				cb = proc do |f|
					f.binmode if binary
					written = f.write(data)
					sync(f)
					ok = true
				end
				if open_kw.empty?
					File.open(tmp, mode, &cb)
				else
					File.open(tmp, mode, **open_kw, &cb)
				end
				commit_tmp(tmp, dst) if ok
				written
			ensure
				if !ok && File.exist?(tmp)
					File.delete(tmp) rescue nil
				end
			end
		end

		def self.recover_tree(dir, depth = 0)
			return unless depth <= 3 && File.directory?(dir)
			entries = (Dir.entries(dir) rescue [])
			entries.each do |e|
				next if e == "." || e == ".."
				full = File.join(dir, e)
				if e.end_with?(".sw2bak")
					orig = full[0...-7]
					if !File.file?(orig) || (File.size(orig) rescue 0) <= 0
						if (File.size(full) rescue 0) > 0
							File.delete(orig) if File.exist?(orig) rescue nil
							if (File.rename(full, orig) rescue false)
								puts "[saves] restored #{orig} from interrupted save backup" rescue nil
							end
						else
							File.delete(full) rescue nil
						end
					else
						File.delete(full) rescue nil
					end
				elsif e.end_with?(".sw2old")
					recover_old(full)
				elsif ((depth == 0 && e =~ /\A(?:save|saves|userdata)\z/i) || (depth > 0 && depth < 3 && !e.include?("."))) && File.directory?(full)
					recover_tree(full, depth + 1)
				end
			end
			(Dir.entries(dir) rescue []).each do |e|
				next unless e.end_with?(".sw2tmp")
				File.delete(File.join(dir, e)) rescue nil
			end
		rescue StandardError
		end

		def self.recover_boot
			return if @recovered
			@recovered = true
			recover_tree(Dir.pwd, 0)
		end
	end

	SW2SafeSave.recover_boot

	File.singleton_class.prepend(Module.new do
		def open(*a, **k, &b)
			if !a.empty? && SW2SafeSave.trunc_write_mode?(a[1] || k[:mode]) && SW2SafeSave.target_path?(a[0])
				return SW2SafeSave.atomic_open(a[0], a[1..-1] || [], k, &b) if b
				return SW2SafeSave.guarded_open(a[0]) { super(*a, **k) }
			end
			k.empty? ? super(*a, &b) : super(*a, **k, &b)
		end

		def new(*a, **k, &b)
			if equal?(File) && !a.empty? && SW2SafeSave.trunc_write_mode?(a[1] || k[:mode]) && SW2SafeSave.target_path?(a[0])
				return SW2SafeSave.guarded_open(a[0]) { super(*a, **k) }
			end
			k.empty? ? super(*a, &b) : super(*a, **k, &b)
		end
	end)

	module Kernel
		alias_method :__sw2_safesave_open, :open
		private :__sw2_safesave_open
		def open(*a, **k, &b)
			if !a.empty? && SW2SafeSave.trunc_write_mode?(a[1] || k[:mode]) && SW2SafeSave.target_path?(a[0])
				return File.open(*a, **k, &b)
			end
			k.empty? ? __sw2_safesave_open(*a, &b) : __sw2_safesave_open(*a, **k, &b)
		end
		private :open
		module_function :open

		# The engine's own save_data (Pokemon Essentials and others)
		if private_method_defined?(:save_data) || method_defined?(:save_data)
			alias_method :__sw2_safesave_save_data, :save_data
			private :__sw2_safesave_save_data
			def save_data(obj, filename)
				return __sw2_safesave_save_data(obj, filename) unless SW2SafeSave.target_path?(filename)
				dst = SW2PathFix.fix(filename)
				tmp = "#{dst}.sw2tmp"
				done = false
				begin
					__sw2_safesave_save_data(obj, tmp)
					done = true
				ensure
					(File.delete(tmp) rescue nil) unless done
				end
				File.open(tmp, "rb+") { |f| SW2SafeSave.sync(f) } rescue nil
				SW2SafeSave.commit_tmp(tmp, dst)
				nil
			end
			private :save_data
			module_function :save_data
		end
	end

	[File, IO].each do |klass|
		klass.singleton_class.prepend(Module.new do
			def binwrite(name, string, *rest, **k)
				if rest.empty? && !k.key?(:offset) && SW2SafeSave.target_path?(name) &&
						SW2SafeSave.trunc_write_mode?(k[:mode] || "wb")
					return SW2SafeSave.atomic_write_bytes(name, string, true, k)
				end
				k.empty? ? super(name, string, *rest) : super(name, string, *rest, **k)
			end

			def write(name, string, *rest, **k)
				if rest.empty? && !k.key?(:offset) && SW2SafeSave.target_path?(name) &&
						SW2SafeSave.trunc_write_mode?(k[:mode] || "w")
					return SW2SafeSave.atomic_write_bytes(name, string, false, k)
				end
				k.empty? ? super(name, string, *rest) : super(name, string, *rest, **k)
			end
		end)
	end

	class File
		prepend(Module.new do
			def close
				if !closed? && respond_to?(:path) && SW2SafeSave.target_path?(path)
					begin
						flush
						fsync
					rescue StandardError, IOError, NotImplementedError
					end
				end
				res = super
				SW2SafeSave.closed(self) if instance_variable_defined?(:@sw2_old)
				res
			end
		end)
	end
end

# --- Ruby 1.8 semantics XP (RGSS1) scripts rely on (same as the official mkxp ruby18_comp.rb).
if defined?(RPG::Cache)
	class Array
		def to_s; join; end
	end
	class NilClass
		def id; 4; end
	end
end

# --- `require` fallback. mkxp-z ships no Ruby stdlib, and $LOAD_PATH entries such as "stdlib" (Pokemon
#     Reborn) or "sdmc:/..." do not resolve through Ruby's own lookup on Switch. When `require` fails:
#       1. a library compiled into mkxp-z (Zlib, ...) only needs to be marked loaded;
#       2. network libraries get offline stubs that raise SocketError (a StandardError, so update checks
#          that `rescue => e` keep booting);
#       3. otherwise search $LOAD_PATH, the game's stdlib/ lib/ gems/ folders and romfs:/stdlib for <name>.rb.
module SW2Require
	BUILTIN = { "zlib" => :Zlib, "stringio" => :StringIO, "fiddle" => :Fiddle, "etc" => :Etc,
		"json" => :JSON, "digest" => :Digest, "rbconfig" => :RbConfig, "thread" => :Thread,
		"enumerator" => :Enumerator, "rational" => :Rational, "complex" => :Complex, "fiber" => :Fiber,
		"monitor" => :Monitor, "objspace" => :ObjectSpace, "pathname" => :Pathname }
	# Compiled in only half way: the C part is built into mkxp-z, the methods written in Ruby (Pathname#parent,
	# #join, #children, ...) come from romfs:/stdlib/<name>.rb, which itself requires "<name>.so".
	SPLIT = %w[pathname]
	NETWORK = %w[socket net/http net/https net/protocol net/ftp net/smtp net/pop openssl open-uri resolv ipaddr]

	def self.absolute?(d)
		d.start_with?("/") || d =~ /\A[A-Za-z0-9_]+:\//
	end

	def self.abs(d)
		d = d.to_s
		absolute?(d) ? d : File.join(Dir.pwd, d)
	end

	def self.dirs
		list = []
		$LOAD_PATH.each { |d| list << abs(d) if d.is_a?(String) }
		%w[stdlib lib gems].each { |d| list << File.join(Dir.pwd, d) }
		list << "romfs:/stdlib"
		list.uniq
	end

	def self.find(base)
		return (File.file?(base + ".rb") ? base + ".rb" : nil) if absolute?(base)
		dirs.each do |d|
			path = "#{d}/#{base}.rb"
			return path if (File.file?(path) rescue false)
		end
		nil
	end

	def self.load_file(path)
		return false if $LOADED_FEATURES.include?(path)
		$LOADED_FEATURES << path
		begin
			TOPLEVEL_BINDING.eval(File.read(path), path)
		rescue Exception
			$LOADED_FEATURES.delete(path)
			raise
		end
		true
	end

	def self.network_stub(base)
		Object.const_set(:SocketError, Class.new(StandardError)) unless defined?(::SocketError)
		unless defined?(::Net::HTTP)
			Object.const_set(:Net, Module.new) unless defined?(::Net)
			http = Class.new do
				def self.offline(*); raise ::SocketError, "network access is not available on Switch"; end
				class << self
					%i[start get get_response get_print post post_form new].each { |m| alias_method m, :offline }
				end
			end
			%w[Get Post Head Put Delete].each { |c| http.const_set(c, Class.new { def initialize(*); end; def []=(*); end }) }
			::Net.const_set(:HTTP, http)
			::Net.const_set(:HTTPS, http) unless defined?(::Net::HTTPS)
			::Net.const_set(:OpenTimeout, Class.new(StandardError)) unless defined?(::Net::OpenTimeout)
			::Net.const_set(:ReadTimeout, Class.new(StandardError)) unless defined?(::Net::ReadTimeout)
		end
		unless defined?(::OpenSSL)
			Object.const_set(:OpenSSL, Module.new)
			::OpenSSL.const_set(:SSL, Module.new)
			::OpenSSL::SSL.const_set(:VERIFY_PEER, 1)
			::OpenSSL::SSL.const_set(:VERIFY_NONE, 0)
			::OpenSSL::SSL.const_set(:SSLError, Class.new(StandardError))
		end
		if base == "open-uri" || base == "net/http" || base == "net/https"
			begin; require "uri"; rescue LoadError; end
			if defined?(::URI) && !::URI.respond_to?(:open)
				::URI.define_singleton_method(:open) { |*| raise ::SocketError, "network access is not available on Switch" }
			end
		end
		$LOADED_FEATURES << "#{base}.rb"
		true
	end
end

module Kernel
	alias_method :__sw2_orig_require, :require
	private :__sw2_orig_require

	def require(name)
		loaded = __sw2_orig_require(name)
		# A statically linked C extension satisfies `require "pathname"` by itself, without its Ruby half
		base = name.to_s.sub(/\.rb\z/, "")
		if SW2Require::SPLIT.include?(base)
			const = SW2Require::BUILTIN[base]
			if const && Object.const_defined?(const) && (path = SW2Require.find(base))
				SW2Require.load_file(path)
			end
		end
		loaded
	rescue LoadError => e
		base = name.to_s.sub(/\.(rb|so|bundle|dll)\z/, "")
		feat = "#{base}.rb"
		return false if $LOADED_FEATURES.include?(feat)
		const = SW2Require::BUILTIN[base]
		split_ruby_half = SW2Require::SPLIT.include?(base) && !name.to_s.end_with?(".so")
		if const && Object.const_defined?(const) && !(split_ruby_half && SW2Require.find(base))
			$LOADED_FEATURES << feat
			return true
		end
		return SW2Require.network_stub(base) if SW2Require::NETWORK.include?(base)
		path = SW2Require.find(base)
		raise e unless path
		SW2Require.load_file(path)
	end
	private :require
	module_function :require

	def require_relative(name)
		loc = caller_locations(1, 1)[0]
		from = (loc.absolute_path || loc.path).to_s
		base = File.join(File.dirname(from), name.to_s)
		base = File.join(Dir.pwd, base) unless SW2Require.absolute?(base)
		path = base.end_with?(".rb") ? base : base + ".rb"
		raise LoadError, "cannot load such file -- #{base}" unless (File.file?(path) rescue false)
		SW2Require.load_file(path)
	end
	private :require_relative
	module_function :require_relative
end

# --- Extra Input constants from newer mkxp-z forks (Pokemon Reborn ships one): D/E/F, F3/F4,
#     PAGEUP/PAGEDOWN and KEY_<scancode> symbols for triggerex?. Unknown buttons resolve to
#     Input::None (0) so `trigger?(Input::E)` is simply false instead of a NameError.
if defined?(Input)
	module Input
		def self.const_missing(name)
			n = name.to_s
			value =
				if n.start_with?("KEY_") && n.length > 4
					n[4..-1].to_sym
				elsif n == "PAGEUP" && const_defined?(:L, false)
					const_get(:L)
				elsif n == "PAGEDOWN" && const_defined?(:R, false)
					const_get(:R)
				elsif n =~ /\A(?:[A-Z]|F\d{1,2}|[A-Z]+)\z/
					0
				else
					return super
				end
			const_set(name, value)
		end
	end
end

# --- Pathname: the C half is compiled into mkxp-z, so the class exists without its Ruby half and games that
#     use it (Pokemon Rejuvenation's NewGamePlus: Pathname#parent) hit NoMethodError, with or without
#     `require "pathname"`, which the C half alone satisfies. Load the Ruby half up front.
unless defined?(::Pathname) && ::Pathname.method_defined?(:parent)
	begin
		require "pathname"
		System.puts("[stdlib] Pathname#parent still missing after require") rescue nil unless ::Pathname.method_defined?(:parent)
	rescue LoadError, StandardError => e
		System.puts("[stdlib] pathname.rb not loaded: #{e.class}: #{e.message}") rescue nil
	end
end

# --- Speed: IO.foreach (and File.foreach) with the default line separator. A line can only hold "\r\n"
#     at its very end, so drop that '\r' directly instead of a gsub per line. Pokemon Infinite Fusion reads
#     250 000-line files this way at boot and whenever a Pokemon is shown.
class << IO
	if method_defined?(:__sw2_orig_s_foreach)
		def foreach(name, *args, **kwargs, &block)
			return __sw2_orig_s_foreach(name, *args, **kwargs) unless block_given?
			unless args.empty? && kwargs.empty?
				return __sw2_orig_s_foreach(name, *args, **kwargs, &block) if Switch2TextModeCompat.binary_opts?(args, kwargs)
				return __sw2_orig_s_foreach(name, *args, **kwargs) do |line|
					yield(line.is_a?(String) ? Switch2TextModeCompat.strip_crlf(line) : line)
				end
			end
			# Single sequential read + C-level gsub!("\r\n", "\n") + each_line avoids 250k Ruby
			# wrapper invocations and per-line econv overhead on huge files like CUSTOM_SPRITES.
			if name.is_a?(String)
				begin
					sz = File.size?(name)
					if sz && sz <= 33_554_432
						data = File.binread(name)
						data.force_encoding(Encoding::UTF_8)
						data.gsub!("\r\n", "\n") if data.include?("\r\n")
						data.each_line(&block)
						return nil
					end
				rescue StandardError
				end
			end
			__sw2_orig_s_foreach(name) do |line|
				line.delete_suffix!("\r\n") && (line << "\n") if line.end_with?("\r\n")
				yield line
			end
		end
	end
end

# (once: a second run would stack the wrappers onto themselves)
unless defined?(::SW2ExistCache)
# --- Speed: games ask whether the same Graphics/ and Audio/ files exist over and over (Pokemon Essentials
#     resolves the message windowskin every frame), and every answer is a stat on the SD card. Remember the
#     answers for relative Graphics/ and Audio/ paths; any file write, rename or delete forgets them all.
module SW2ExistCache
	PATH = /\A(?:\.\/)?(?:graphics|audio)[\/\\]/i
	@cache = { exist: {}, file: {}, dir: {} }
	@written = {}
	@pwd = nil

	def self.pwd
		@pwd ||= Dir.pwd
	end

	def self.reset_pwd
		@pwd = nil
	end

	def self.norm(path)
		s = path.include?("\\") ? path.tr("\\", "/") : path
		s = s.byteslice(2, s.bytesize - 2) if s.start_with?("./")
		s.downcase
	end

	def self.get(kind, path)
		return yield unless path.is_a?(String) && PATH.match?(path)
		rel = norm(path)
		cur_pwd = pwd
		h = (@cache[kind][cur_pwd] ||= {})
		v = h[rel]
		return v unless v.nil?
		# Fast path: consult C++ pathCache (O(1) positive + negative) for unmodified Graphics/Audio paths
		# instead of hitting the SD card with POSIX stat() on every battle/cry/overworld check.
		wmap = @written[cur_pwd]
		if (kind == :exist || kind == :file) && !(wmap && wmap[rel]) && defined?(System) && System.respond_to?(:file_exist?)
			ce = System.file_exist?(rel)
			if ce == false
				h[rel] = false
				return false
			elsif kind == :exist && ce == true
				h[rel] = true
				return true
			end
		end
		v = yield
		h[rel] = v if v == true || v == false
		v
	end

	def self.clear
		@cache.each_value(&:clear)
	end

	def self.invalidate(path)
		if path.is_a?(String)
			return unless PATH.match?(path)
			cur_pwd = pwd
			rel = norm(path)
			(@written[cur_pwd] ||= {})[rel] = true
			@cache.each_value { |by_pwd| sub = by_pwd[cur_pwd]; sub.delete(rel) if sub }
		else
			clear
		end
	end

	def self.write_mode?(mode)
		return false if mode.nil?
		if mode.is_a?(Integer)
			return (mode & (File::WRONLY | File::RDWR | File::CREAT | File::TRUNC | File::APPEND)) != 0
		end
		mode.to_s.split(":").first.to_s.match?(/[wa+]/)
	end

	def self.cached(target, map)
		mod = Module.new do
			map.each do |m, kind|
				next unless target.respond_to?(m)
				define_method(m) do |path|
					SW2ExistCache.get(kind, path) { super(path) }
				end
			end
		end
		target.singleton_class.prepend(mod)
	end

	# Calls that always change files: only invalidate if the target path is under Graphics/ or Audio/
	def self.writers(target, names)
		mod = Module.new do
			names.each do |m|
				next unless target.respond_to?(m)
				define_method(m) do |*a, **k, &b|
					if m == :rename || m == :link || m == :symlink || m == :copy_stream
						SW2ExistCache.invalidate(a[0]) if a[0].is_a?(String)
						SW2ExistCache.invalidate(a[1]) if a[1].is_a?(String)
					elsif a[0].is_a?(String)
						SW2ExistCache.invalidate(a[0])
					else
						SW2ExistCache.clear
					end
					k.empty? ? super(*a, &b) : super(*a, **k, &b)
				end
			end
		end
		target.singleton_class.prepend(mod)
	end

	# open / new: only when opened for writing under Graphics/ or Audio/
	def self.openers(target, names)
		mod = Module.new do
			names.each do |m|
				next unless target.respond_to?(m)
				define_method(m) do |*a, **k, &b|
					if a[0].is_a?(String) && SW2ExistCache.write_mode?(a[1] || k[:mode] || (k[:flags] && File::WRONLY))
						SW2ExistCache.invalidate(a[0])
					end
					k.empty? ? super(*a, &b) : super(*a, **k, &b)
				end
			end
		end
		target.singleton_class.prepend(mod)
	end
end
SW2ExistCache.cached(File, { exist?: :exist, exists?: :exist, file?: :file, directory?: :dir })
SW2ExistCache.cached(FileTest, { exist?: :exist, exists?: :exist, file?: :file, directory?: :dir })
SW2ExistCache.cached(Dir, { exist?: :dir, exists?: :dir })
SW2ExistCache.writers(File, [:delete, :unlink, :rename, :write, :binwrite, :symlink, :link, :truncate, :utime])
SW2ExistCache.writers(IO, [:write, :binwrite, :copy_stream])
SW2ExistCache.writers(Dir, [:mkdir, :rmdir, :delete, :unlink])
SW2ExistCache.openers(File, [:open, :new])
SW2ExistCache.openers(IO, [:sysopen])
Dir.singleton_class.prepend(Module.new do
	def chdir(*a, &b)
		SW2ExistCache.reset_pwd
		if b
			super(*a) do |*ba|
				SW2ExistCache.reset_pwd
				b.call(*ba)
			end
		else
			super(*a)
		end
	ensure
		SW2ExistCache.reset_pwd
	end
end)
module Kernel
	alias_method :__sw2_cache_open, :open
	def open(*a, **k, &b)
		if a[0].is_a?(String) && SW2ExistCache.write_mode?(a[1] || k[:mode])
			SW2ExistCache.invalidate(a[0])
		end
		k.empty? ? __sw2_cache_open(*a, &b) : __sw2_cache_open(*a, **k, &b)
	end
	private :open
end
class Bitmap
	if method_defined?(:to_file)
		alias_method :__sw2_cache_to_file, :to_file
		def to_file(*a, &b)
			SW2ExistCache.invalidate(a[0])
			__sw2_cache_to_file(*a, &b)
		end
	end
end

# --- Faster versions of a few game functions, swapped in when the game defines them (same results):
#     - Pokemon Infinite Fusion reads the 6.8 MB Data/sprites/Sprite_Credits.csv line by line each time a
#       Pokemon is shown (getSpriteCredits) or a battle starts (map_alt_sprite_letters_for_pokemon): about
#       1 s each on the Switch. Search the file in memory instead.
#     - Pokemon Essentials' pbGetFileChar opens a Graphics/ or Audio/ file to read its first byte, to check
#       that it exists, several times a frame. Remember the answer like the file checks above.
module SW2GameFast
	@data = nil
	@defining = false
	CHAR_NONE = Object.new
	@chars = {}

	def self.credits
		@data ||= "\n".b + File.binread(Settings::CREDITS_FILE_PATH)
	end

	# The line (as File.foreach yields it) of every line starting with prefix, in file order
	def self.each_line_starting(prefix)
		data = credits
		key = "\n#{prefix}".b
		i = data.index(key)
		while i
			ls = i + 1
			le = data.index("\n".b, ls)
			line = le ? data.byteslice(ls, le - ls + 1) : data.byteslice(ls, data.bytesize - ls)
			yield Switch2TextModeCompat.strip_crlf(line.force_encoding(Encoding::UTF_8))
			break unless le
			i = data.index(key, le)
		end
	end

	def self.sprite_credits(name)
		return nil if name.nil?
		name = name.to_s
		each_line_starting("#{name},") { |line| return line.split(",")[1] }
		nil
	end

	def self.alt_sprite_letters(sprite_name)
		raise ArgumentError, "empty name" if sprite_name.nil? || sprite_name.to_s.empty?
		alt = {}
		each_line_starting(sprite_name) do |line|
			row = line.strip.split(",")
			name = row[0]
			next unless name && name.start_with?(sprite_name)
			suffix = name[sprite_name.length..-1] || ""
			if suffix.empty?
				alt[""] = row[2]
				next
			end
			next unless suffix.match?(/\A[a-zA-Z]+\z/)
			alt[suffix] = row[2]
		end
		alt
	end

	def self.file_char(file)
		return yield unless file.is_a?(String) && SW2ExistCache::PATH.match?(file)
		v = @chars[file]
		return (v.equal?(CHAR_NONE) ? nil : v.dup) unless v.nil?
		v = yield
		@chars[file] = v.nil? ? CHAR_NONE : v.dup.freeze if v.nil? || v.is_a?(String)
		v
	end

	def self.clear_chars
		@chars.clear
	end

	# name => [condition, how to call the fast version(receiver, orig_name, args)]
	HOOKS = {
		getSpriteCredits: [-> { defined?(::Settings::CREDITS_FILE_PATH) },
			->(_recv, _orig, args) { SW2GameFast.sprite_credits(args[0]) }],
		map_alt_sprite_letters_for_pokemon: [-> { defined?(::Settings::CREDITS_FILE_PATH) },
			->(_recv, _orig, args) { SW2GameFast.alt_sprite_letters(args[0]) }],
		pbGetFileChar: [-> { true },
			->(recv, orig_name, args) { SW2GameFast.file_char(args[0]) { recv.send(orig_name, *args) } }],
	}

	def self.install(name)
		return if @defining
		cond, fast = HOOKS[name]
		return unless cond.call
		@defining = true
		orig_name = :"__sw2_orig_#{name}"
		Object.send(:alias_method, orig_name, name)
		Object.send(:define_method, name) do |*args|
			begin
				fast.call(self, orig_name, args)
			rescue StandardError
				send(orig_name, *args)
			end
		end
		Object.send(:private, name)
		System.puts("[compat] faster #{name}") rescue nil
	ensure
		@defining = false
	end
end
module SW2ExistCache
	class << self
		alias_method :__sw2_clear_paths, :clear
		def clear
			__sw2_clear_paths
			SW2GameFast.clear_chars
		end
	end
end
# --- Pokemon Essentials' SpriteWindow redraws its whole frame (privRefresh: ~25 sprites) after every property
#     set, so creating one window (a message box, the map name popup) redraws it 20-30 times in one frame.
#     While windows are being created, remember that a redraw is due and do it once when creation is done.
#     privRefresh only copies the window's current settings onto its sprites, so the result is the same.
module SW2WindowBatch
	@depth = 0
	@pending = {}.compare_by_identity
	@installed = false

	class << self
		attr_reader :depth

		def defer(win, change_bitmap)
			@pending[win] = (@pending[win] || false) || change_bitmap
		end

		def build
			@depth += 1
			yield
		ensure
			@depth -= 1
			flush if @depth == 0
		end

		def flush
			return if @pending.empty?
			list = @pending
			@pending = {}.compare_by_identity
			list.each do |win, change_bitmap|
				begin
					win.send(:privRefresh, change_bitmap) unless win.disposed?
				rescue StandardError
				end
			end
		end

		def install(klass)
			return if @installed
			@installed = true
			klass.prepend(Module.new do
				def privRefresh(changeBitmap = false)
					return SW2WindowBatch.defer(self, changeBitmap ? true : false) if SW2WindowBatch.depth > 0
					super
				end
			end)
			klass.singleton_class.prepend(Module.new do
				def new(*a, **k, &b)
					SW2WindowBatch.build { k.empty? ? super(*a, &b) : super(*a, **k, &b) }
				end
			end)
			System.puts("[compat] windows draw their frame once when created") rescue nil
		end
	end
end

# --- Pokemon Essentials-style caches with reference counts (BitmapWrapper#addRef, RPG::Cache.fromCache) free a
#     picture as soon as its last sprite lets go of it. A map change disposes every sprite and clears the cache,
#     so the next map decoded the same character pictures again (~0.16 s per map change), and a panorama that a
#     map sets again and again was decoded every time. A picture about to be freed stays alive here while the
#     cache still lists it (newest 192, up to 24 megapixels); when the cache hands it out again it leaves the pool.
module SW2BitmapPool
	MAX_COUNT = 192
	MAX_PIXELS = 24_000_000
	@pool = {}.compare_by_identity # bitmap => cache key
	@pixels = 0
	@installed = false

	class << self
		def cache
			RPG::Cache.instance_variable_get(:@cache)
		end

		def hold(bmp)
			c = cache
			return false unless c.is_a?(Hash)
			key = @pool[bmp] || c.key(bmp)
			path = key.is_a?(Array) ? key[0] : key
			return false unless path.is_a?(String)
			unless @pool.key?(bmp)
				px = bmp.width * bmp.height
				return false if px > MAX_PIXELS / 4
				@pool[bmp] = key
				@pixels += px
			end
			evict while @pool.size > MAX_COUNT || @pixels > MAX_PIXELS
			true
		rescue StandardError
			false
		end

		def take(bmp)
			return unless @pool.key?(bmp)
			@pool.delete(bmp)
			@pixels -= bmp.width * bmp.height
		end

		def evict
			bmp, key = @pool.first
			take(bmp)
			c = cache
			c.delete(key) if c.is_a?(Hash) && c[key].equal?(bmp)
			Bitmap.instance_method(:dispose).bind(bmp).call unless bmp.disposed?
		end

		def restore(c)
			return unless c.is_a?(Hash)
			@pool.each { |bmp, key| c[key] = bmp unless bmp.disposed? || c.key?(key) }
		end

		def install(klass)
			return if @installed || !defined?(RPG::Cache) || !RPG::Cache.respond_to?(:fromCache)
			@installed = true
			klass.prepend(Module.new do
				def dispose
					if !disposed? && @refcount.to_i <= 1 && !(respond_to?(:never_dispose) && never_dispose) &&
					   SW2BitmapPool.hold(self)
						@refcount = 0
						return
					end
					super
				end

				def addRef
					SW2BitmapPool.take(self)
					super
				end
			end)
			RPG::Cache.singleton_class.prepend(Module.new do
				def clear(*a)
					res = super
					SW2BitmapPool.restore(@cache)
					res
				end
			end)
			System.puts("[compat] pictures stay cached for the next map") rescue nil
		end
	end
end

Object.singleton_class.prepend(Module.new do
	def method_added(name)
		super
		if equal?(Object)
			SW2GameFast.install(name) if SW2GameFast::HOOKS.key?(name)
		elsif name == :privRefresh && Module.instance_method(:name).bind(self).call == "SpriteWindow"
			SW2WindowBatch.install(self)
		elsif name == :addRef && Module.instance_method(:name).bind(self).call == "BitmapWrapper"
			SW2BitmapPool.install(self)
		end
	end
end)

# --- Guard Process.wait/waitpid against nil pid (e.g. Pokemon Rejuvenation TextToSpeech.rb
#     calls Process.wait(spawn(...)) where spawn is stubbed to nil on Switch).
if defined?(::Process)
	::Process.singleton_class.prepend(Module.new do
		def wait(pid = -1, flags = 0)
			return nil if pid.nil?
			super
		end
		def waitpid(pid = -1, flags = 0)
			return nil if pid.nil?
			super
		end
	end)
end
end # unless defined?(::SW2ExistCache)
