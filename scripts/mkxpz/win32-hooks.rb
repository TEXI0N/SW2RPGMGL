
# [switch2-win32-hooks-v1]
SW2_MODULE_NAME = Module.instance_method(:name) unless defined?(SW2_MODULE_NAME)
# Appended to scripts/preload/win32_wrap.rb by scripts/patch-mkxpz-switch2.py, i.e. after Win32API is
# defined. Native DLLs whose names are not valid Ruby constants ("RGSS Linker.dll", "RGSS FmodEx.dll")
# can't be dispatched through Win32API_Impl, so they are hooked here by (dll, function) name.
module SW2Win32Hooks
	HOOKS = {}

	def self.key(dll, func)
		[dll.to_s.downcase.sub(/\.dll\z/, "").strip, func.to_s.downcase]
	end

	def self.add(dll, func, &blk)
		HOOKS[key(dll, func)] = blk
	end

	def initialize(dll, func, *args)
		@sw2_hook = HOOKS[SW2Win32Hooks.key(dll, func)]
		return if @sw2_hook
		super
	end

	def call(*args)
		h = @sw2_hook
		return h.call(args) if h
		super
	end

	def Call(*args)
		call(*args)
	end
end
Win32API.prepend(SW2Win32Hooks) if defined?(Win32API)

# RGSS Linker (Nuri Yuri): native extension loader. Report success; the extensions themselves
# are provided as Ruby emulations below.
SW2Win32Hooks.add("RGSS Linker", "RGSSLinker_Initialize") { |_| 1 }

# Steamworks C API (steam_api.dll / steam_api64.dll) & Freebird Games UtilsSteam.dll / Utils.dll:
# Games like Finding Paradise check `SteamAPI_Init.call == 1` at startup and exit with a message box
# if it returns 0, then poll UtilsSteam.dll for achievement state on every Graphics.update.
module SW2SteamAchievements
	@unlocked = nil

	def self.store_path
		base = ENV["APPDATA"] || File.join(Dir.pwd, "userdata")
		File.join(base, "sw2_steam_achievements.txt")
	end

	def self.unlocked_set
		if @unlocked.nil?
			@unlocked = {}
			begin
				p = store_path
				if File.file?(p)
					File.readlines(p).each do |line|
						k = line.to_s.strip
						@unlocked[k] = true unless k.empty?
					end
				end
			rescue StandardError
			end
		end
		@unlocked
	end

	def self.unlocked?(api_name)
		unlocked_set[api_name.to_s.strip] ? true : false
	end

	def self.unlock(api_name)
		key = api_name.to_s.strip
		return true if key.empty?
		set = unlocked_set
		unless set[key]
			set[key] = true
			begin
				File.open(store_path, "ab") { |f| f.write("#{key}\n") }
			rescue StandardError
			end
		end
		true
	end

	def self.reset_all
		@unlocked = {}
		begin
			p = store_path
			File.delete(p) if File.file?(p)
		rescue StandardError
		end
		true
	end

	def self.write_cstr(dst, text, max_len)
		buf = defined?(resolve_win32_buffer) ? resolve_win32_buffer(dst) : dst
		return 0 unless buf.respond_to?(:setbyte)
		limit = max_len.to_i
		limit = buf.bytesize if limit <= 0 && buf.respond_to?(:bytesize)
		return 0 if limit <= 0
		bytes = text.to_s.bytes[0, [limit - 1, 0].max] || []
		bytes.each_with_index { |b, i| buf.setbyte(i, b) }
		buf.setbyte(bytes.length, 0) if !buf.respond_to?(:bytesize) || bytes.length < buf.bytesize
		1
	rescue StandardError
		0
	end
end

%w[steam_api steam_api64].each do |dll|
	%w[SteamAPI_Init SteamAPI_InitSafe SteamAPI_IsSteamRunning SteamAPI_GetHSteamUser SteamAPI_GetHSteamPipe].each do |fn|
		SW2Win32Hooks.add(dll, fn) { |_| 1 }
	end
	%w[SteamAPI_RestartAppIfNecessary SteamAPI_Shutdown SteamAPI_RunCallbacks SteamAPI_RegisterCallback SteamAPI_UnregisterCallback SteamAPI_WriteMiniDump].each do |fn|
		SW2Win32Hooks.add(dll, fn) { |_| 0 }
	end
end

SW2Win32Hooks.add("UtilsSteam", "callbackReceived") { |_| 1 }
SW2Win32Hooks.add("UtilsSteam", "getAchievementStatus") { |args| SW2SteamAchievements.unlocked?(args[0]) ? 1 : 0 }
SW2Win32Hooks.add("UtilsSteam", "setAchievement") { |args| SW2SteamAchievements.unlock(args[0]); 1 }
SW2Win32Hooks.add("UtilsSteam", "getAchievementName") { |args| SW2SteamAchievements.write_cstr(args[1], args[0].to_s, args[2] || 256) }
SW2Win32Hooks.add("UtilsSteam", "getAchievementDesc") { |args| SW2SteamAchievements.write_cstr(args[1], "", args[2] || 256) }
SW2Win32Hooks.add("UtilsSteam", "testResetAllStats") { |_| SW2SteamAchievements.reset_all; 1 }

SW2Win32Hooks.add("Utils", "IsFullScreen") { |_| 1 }
%w[ShellExecute ShellExecuteA ShellExecuteW].each do |fn|
	SW2Win32Hooks.add("shell32", fn) { |_| 33 }
end

# Switch 2 touch/controller cursor coordination for Win32 GetCursorPos:
# Games with custom mouse scripts (Finding Paradise, To the Moon, SephirothSpawn Mouse) poll GetCursorPos
# every frame and force Window_Selectable#@index to whatever item the cursor sits over. On Switch, SDL's
# initial (0, 0) or last touchscreen tap coordinate would otherwise park a cursor on screen and fight D-Pad
# menu navigation. Keep the virtual cursor off-window (-100, -100) until touch actually moves/presses, and
# re-park it as soon as any Joy-Con / Pro Controller button or stick is used.
if defined?(Win32API_Impl::User32::GetCursorPos)
	class Win32API_Impl::User32::GetCursorPos
		AXIS_DEADZONE = 0x4000

		def initialize
			@last_mx = (Input.mouse_x rescue 0)
			@last_my = (Input.mouse_y rescue 0)
			@touch_active = false
		end

		def controller_used?
			if defined?(Input::Controller)
				btns = (Input::Controller.raw_button_states rescue nil)
				return true if btns && btns.any? { |b| b }
				axes = (Input::Controller.raw_axes rescue nil)
				if axes
					return true if axes[0].to_i.abs > AXIS_DEADZONE || axes[1].to_i.abs > AXIS_DEADZONE ||
					               axes[2].to_i.abs > AXIS_DEADZONE || axes[3].to_i.abs > AXIS_DEADZONE ||
					               axes[4].to_i > AXIS_DEADZONE || axes[5].to_i > AXIS_DEADZONE
				end
			end
			false
		end

		def call(args)
			pump_mkxp_raw_input_once_per_frame if defined?(pump_mkxp_raw_input_once_per_frame)
			mx = (Input.mouse_x rescue 0)
			my = (Input.mouse_y rescue 0)
			m_down = if Input.respond_to?(:__mkxp_raw_press?) && defined?(Input::MKXP_MOUSELEFT)
				Input.__mkxp_raw_press?(Input::MKXP_MOUSELEFT)
			else
				(Input.press?(Input::MOUSELEFT) rescue false)
			end
			if m_down || mx != @last_mx || my != @last_my
				@last_mx = mx
				@last_my = my
				@touch_active = true if m_down || mx != 0 || my != 0
			elsif @touch_active && controller_used?
				@touch_active = false
			end
			out = (@touch_active ? [mx, my] : [-100, -100]).pack("ll")
			memcpy_string(args[0], out)
			1
		end
	end
end

# Poccil's WASD MODULE (used by To the Moon & Finding Paradise) replaces Input and maps W/A/S/D
# (0x57/0x41/0x53/0x44) to UP/LEFT/DOWN/RIGHT, which collides with SwitchControls' default key bindings
# for X (LShift+D), R (D+PageDown), ZR (W), and Right Stick (A/S). Keep Arrow keys (D-Pad & Left Stick)
# for directions and PageDown (0x22) for Input::R so controller buttons never cause unintended movement.
if defined?(Input)
	class << Input
		alias_method :__sw2_wasd_singleton_method_added, :singleton_method_added
		def singleton_method_added(m)
			__sw2_wasd_singleton_method_added(m)
			return if m != :buttonToKey || @sw2_patching_wasd
			@sw2_patching_wasd = true
			begin
				orig = method(:buttonToKey)
				define_singleton_method(:buttonToKey) do |button|
					keys = orig.call(button)
					return keys unless keys.is_a?(Array)
					case button
					when 2 then keys.include?(0x28) ? [0x28] : keys # DOWN: Down arrow
					when 4 then keys.include?(0x25) ? [0x25] : keys # LEFT: Left arrow
					when 6 then keys.include?(0x27) ? [0x27] : keys # RIGHT: Right arrow
					when 8 then keys.include?(0x26) ? [0x26] : keys # UP: Up arrow
					when 18 then keys.include?(0x22) ? (keys - [0x57]) : keys # R: PageDown without W
					else keys
					end
				end
				System.puts("[input] Adapted WASD MODULE buttonToKey for Switch controller") rescue nil
			ensure
				@sw2_patching_wasd = false
			end
		end
	end
end

# Track Graphics.freeze / Graphics.transition state in Ruby (RGSS / mkxp-z has no Graphics.frozen? getter),
# so SW2Loading and SW2MsgBox can always unfreeze before presenting an overlay.
if defined?(Graphics)
	class << Graphics
		unless method_defined?(:sw2_frozen?)
			alias_method :__sw2_orig_freeze, :freeze
			alias_method :__sw2_orig_transition, :transition
			def freeze(*args)
				@sw2_frozen = true
				__sw2_orig_freeze(*args)
			end
			def transition(*args)
				@sw2_frozen = false
				__sw2_orig_transition(*args)
			end
			def sw2_frozen?
				@sw2_frozen ? true : false
			end
		end
	end
end

# RGSS FmodEx (Nuri Yuri): FMOD-based Audio replacement used by Pokemon Essentials games such as
# Pokemon Uranium. Emulate ::FmodEx on top of mkxp-z's own Audio module (captured before the game's
# script replaces the Audio functions with FmodEx-backed ones).
SW2Win32Hooks.add("RGSS FmodEx", "Init_FmodEx") do |_|
	unless defined?(::FmodEx)
		orig = {}
		%i[bgm_play bgm_fade bgm_stop bgs_play bgs_fade bgs_stop me_play me_fade me_stop se_play se_stop].each do |m|
			orig[m] = ::Audio.method(m) if ::Audio.respond_to?(m)
		end
		sound = Class.new do
			attr_accessor :volume, :pitch, :position, :length, :loop_start, :loop_end
			def initialize(file, volume, pitch)
				@file = file; @volume = volume; @pitch = pitch; @position = 0; @length = 0
			end
			def set_loop_points(first, last); @loop_start = first; @loop_end = last; true; end
			def playing?; true; end
			def paused?; false; end
			def stop; end
			def name; @file; end
		end
		mod = Module.new
		current = { bgm: nil, bgs: nil, me: nil }
		mod.define_singleton_method(:init) { |*| true }
		mod.define_singleton_method(:release) { |*| true }
		{ bgm: :bgm, bgs: :bgs, me: :me }.each do |kind, slot|
			mod.define_singleton_method(:"#{kind}_play") do |file, volume = 100, pitch = 100, *rest|
				orig[:"#{kind}_play"]&.call(file, volume, pitch)
				current[slot] = sound.new(file, volume, pitch)
			end
			mod.define_singleton_method(:"#{kind}_fade") { |time, *| orig[:"#{kind}_fade"]&.call(time); current[slot] = nil }
			mod.define_singleton_method(:"#{kind}_stop") { |*| orig[:"#{kind}_stop"]&.call; current[slot] = nil }
			mod.define_singleton_method(:"#{kind}_sound") { |*| current[slot] }
		end
		mod.define_singleton_method(:se_play) do |file, volume = 100, pitch = 100, *rest|
			orig[:se_play]&.call(file, volume, pitch)
			sound.new(file, volume, pitch)
		end
		mod.define_singleton_method(:se_stop) { |*| orig[:se_stop]&.call }
		Object.const_set(:FmodEx, mod)
	end
	0
end

# --- print / p / msgbox: on Switch SDL's native message box never appears, but mkxp-z waits for it to be
#     closed, so any RGSS1 `print` (Pokemon Essentials prints every caught exception that way) froze the game
#     on a black screen with no Quick Menu. Log the text and show it in-game instead; A/B dismisses it.
module SW2MsgBox
	def self.wrap_lines(text, width)
		out = []
		text.to_s.gsub("\r\n", "\n").split("\n", -1).each do |line|
			line = line.dup
			out << line.slice!(0, width) while line.length > width
			out << line
		end
		out
	end

	# The + button by itself: through Input it shares Y's keyboard keys (Escape / F6)
	def self.plus_pressed?
		defined?(Input::Controller) && Input::Controller.pressex?(:START)
	rescue StandardError
		false
	end

	def self.ok_or_cancel_triggered?
		if defined?(SwitchControls) && SwitchControls.respond_to?(:raw_trigger?)
			return true if SwitchControls.raw_trigger?(:C, Input::C) || SwitchControls.raw_trigger?(:B, Input::B)
		end
		(Input.trigger?(Input::C) || Input.trigger?(Input::B)) rescue false
	end

	def self.pump_input
		if defined?(SwitchControls) && SwitchControls.respond_to?(:raw_update)
			SwitchControls.raw_update
		else
			Input.update rescue nil
		end
	end

	def self.show(text)
		text = text.to_s
		begin
			System.puts("[msgbox] #{text}")
		rescue StandardError
			$stderr.puts("[msgbox] #{text}") rescue nil
		end
		return nil if @showing || !defined?(Graphics) || !defined?(Sprite) || !defined?(Bitmap)
		@showing = true
		vp = spr = bmp = nil
		begin
			SW2Loading.finish if defined?(SW2Loading) && SW2Loading.respond_to?(:finish)
			w = (Graphics.width rescue 640).to_i
			h = (Graphics.height rescue 480).to_i
			Graphics.transition(0) if (Graphics.respond_to?(:sw2_frozen?) && Graphics.sw2_frozen?) || (Graphics.respond_to?(:frozen?) && Graphics.frozen?)
			vp = Viewport.new(0, 0, w, h)
			vp.z = 0x7ffffff0
			spr = Sprite.new(vp)
			bmp = Bitmap.new(w, h)
			bmp.fill_rect(0, 0, w, h, Color.new(0, 0, 0, 215))
			bmp.font.size = 16 rescue nil
			bmp.font.color = Color.new(255, 255, 255) rescue nil
			cols = [(w - 40) / 8, 20].max
			lines = wrap_lines(text, cols)
			max = [(h - 70) / 20, 1].max
			lines = lines[0, max - 1] + ["..."] if lines.length > max
			lines.each_with_index { |l, i| bmp.draw_text(20, 16 + i * 20, w - 40, 20, l) }
			bmp.draw_text(0, h - 34, w, 24, "A / B: OK      + : Return to Game Select", 1)
			spr.bitmap = bmp
			# wait for release, then a fresh press
			5.times { Graphics.update; pump_input }
			loop do
				Graphics.update
				pump_input
				break if ok_or_cancel_triggered?
				if plus_pressed?
					System.puts("[msgbox] + pressed: returning to Game Select") rescue nil
					Kernel.exit(0) # same as the Quick Menu's "Return to Game Select"
				end
			end
		rescue StandardError, NotImplementedError
		ensure
			spr.dispose if spr && !spr.disposed? rescue nil
			bmp.dispose if bmp && !bmp.disposed? rescue nil
			vp.dispose if vp && !vp.disposed? rescue nil
			@showing = false
		end
		nil
	end
end

module Kernel
	# RGSS3 message boxes
	def msgbox(*args)
		SW2MsgBox.show(args.map(&:to_s).join)
		nil
	end
	def msgbox_p(*args)
		SW2MsgBox.show(args.map(&:inspect).join("\n"))
		args.length <= 1 ? args.first : args
	end
	module_function :msgbox, :msgbox_p

	# RGSS1/2: print and p are message boxes too (in RGSS3 they are plain console output, left alone)
	unless defined?(::RGSS_VERSION)
		def print(*args)
			SW2MsgBox.show(args.map(&:to_s).join)
			nil
		end
		def p(*args)
			SW2MsgBox.show(args.map(&:inspect).join("\n")) unless args.empty?
			args.length <= 1 ? args.first : args
		end
		module_function :print, :p
	end
end

# --- Ruby 1.8 String#[] in Pokemon Essentials' StringInput (files read from an encrypted archive):
#     getc must return the byte value (Integer). In Ruby 3 `@string[@pos]` is a 1-char String, so
#     fgetdw's `ret |= (i << x)` raised TypeError while reading Data/items.dat during boot.
#     Ruby 3's Marshal.load(io) also reads through #getbyte, which StringInput (an IO subclass that never
#     opened a descriptor) inherited from IO -> "IOError: uninitialized stream" when loading messages.
#     Hook every (re)definition of getc on StringInput via IO.inherited + method_added, so the fix sticks
#     no matter how many game scripts reopen the class.
module SW2StringInputFix
	FIXED = Module.new do
		def getc
			raise IOError, 'closed stream' if @closed
			ch = @string.getbyte(@pos)
			@pos += 1
			@pos += 1 if @pos == @string.bytesize
			ch
		end

		def getbyte
			getc
		end

		def readbyte
			b = getc
			raise EOFError, 'end of file reached' if b.nil?
			b
		end
	end

	def self.install(klass)
		return if klass.include?(FIXED)
		klass.prepend(FIXED)
	end
end

if defined?(RPG::Cache)
	class IO
		class << self
			alias_method :__sw2_inherited, :inherited
			def inherited(sub)
				__sw2_inherited(sub)
				# The constant is assigned after `inherited`, so check the name lazily from method_added.
				sub.define_singleton_method(:method_added) do |m|
					super(m) rescue nil
					SW2StringInputFix.install(self) if SW2_MODULE_NAME.bind_call(self) == "StringInput" && (m == :getc || m == :initialize)
				end
			end
		end
	end
end

# --- Diagnostics: opening the "-" Quick Menu logs where the game's Ruby code currently is. The menu runs
#     inside the game's own Graphics.update, so this pinpoints the loop a "stuck" game is spinning in.
#     Module#name is called unbound: games define their own `self.name` on modules (BMSP MapFog::Interface
#     reads $game_map, still nil while scripts load).
module SW2QuickMenuTrace
	def run_quick_menu(*args, &blk)
		begin
			stack = caller(1, 24).reject { |l| l.start_with?("romfs:") }
			System.puts("[quickmenu] opened from game code: " + stack.first(14).join("  <-  "))
		rescue StandardError
		end
		super
	end
end

# --- MGC H-Mode7 (Pokemon Insurgence): Mode 7 maps are drawn by a native library (libhmode7 / hmode7.dll)
#     that can't be loaded on Switch, so HM7::Tilemap.new raises "H-Mode7 library ... is not available" when
#     entering a map tagged [HM7] (e.g. right after New Game). Without the library, report Mode 7 as off:
#     the game's own scripts then build the normal flat Tilemap for those maps.
module SW2Hm7Fallback
	def hm7
		v = super
		return v unless v
		return v unless defined?(::HM7) && ::HM7.respond_to?(:available?)
		return v if (::HM7.available? rescue false)
		unless $sw2_hm7_fallback_logged
			$sw2_hm7_fallback_logged = true
			System.puts("[hm7] H-Mode7 native library unavailable -> drawing Mode 7 maps as normal flat maps") rescue nil
		end
		false
	end
end

# --- Consolidated single :end TracePoint for boot-time class/module hooks (replaces 4 separate TracePoints:
#     SwitchControls quickmenu stack trace, Game_System#hm7 fallback, Input::Pad mute, PokeBattle_Trainer#pokegear).
sw2_boot_pending = { "SwitchControls" => true, "Game_System" => true, "Input::Pad" => true, "PokeBattle_Trainer" => true }
SW2_BOOT_TRACE = TracePoint.new(:end) do |tp|
	m = tp.self
	next unless m.is_a?(Module)
	nm = SW2_MODULE_NAME.bind_call(m)
	next unless sw2_boot_pending[nm]
	case nm
	when "SwitchControls"
		next unless m.respond_to?(:run_quick_menu)
		m.singleton_class.prepend(SW2QuickMenuTrace) unless m.singleton_class.include?(SW2QuickMenuTrace)
		sw2_boot_pending.delete(nm)
	when "Game_System"
		next unless m.is_a?(Class) && m.method_defined?(:hm7)
		m.prepend(SW2Hm7Fallback) unless m.ancestors.include?(SW2Hm7Fallback)
		sw2_boot_pending.delete(nm)
	when "Input::Pad"
		# Games with their own SDL controller layer (Pokemon Insurgence's Input::Pad reads
		# Input::Controller.raw_button_states with an Xbox layout): mute the game's raw pad reader.
		next unless m.respond_to?(:read_controller)
		unless m.instance_variable_get(:@sw2_pad_muted)
			m.instance_variable_set(:@sw2_pad_muted, true)
			count = m.const_defined?(:COUNT, false) ? m.const_get(:COUNT, false) : 32
			m.define_singleton_method(:read_controller) { Array.new(count, false) }
			System.puts("[input] Muted game's own Input::Pad controller reader (Switch controller handled via SwitchControls)") rescue nil
		end
		sw2_boot_pending.delete(nm)
	when "PokeBattle_Trainer"
		# Pokemon Insurgence: DexNav key (R) asks $Trainer.pokegear when $Trainer is nil during intro.
		next unless m.is_a?(Class) && m.method_defined?(:pokegear)
		unless nil.respond_to?(:pokegear)
			NilClass.class_eval { def pokegear; false; end }
			System.puts("[input] DexNav key is ignored until the player exists") rescue nil
		end
		sw2_boot_pending.delete(nm)
	end
	tp.disable if sw2_boot_pending.empty?
end
SW2_BOOT_TRACE.enable

# --- Audio API from newer mkxp-z forks (Pokemon Reborn): positional SE falls back to plain se_play,
#     bgm_position is the older name of bgm_pos.
if defined?(Audio)
	module Audio
		unless respond_to?(:se_play_position)
			def self.se_play_position(name, volume = 100, pitch = 100, *_pos)
				se_play(name, volume, pitch)
			end
		end
		if !respond_to?(:bgm_position) && respond_to?(:bgm_pos)
			def self.bgm_position(*a); bgm_pos(*a); end
		end
	end
end

# --- Pokemon Reborn's own mkxp-z build has a native TilemapUtils (Scene_Map calls
#     TilemapUtils.updateAutoTiles every frame). mkxp-z's built-in Tilemap animates autotiles by itself.
unless defined?(TilemapUtils)
	module TilemapUtils
		def self.updateAutoTiles(*); end
		def self.method_missing(*); nil; end
		def self.respond_to_missing?(*); true; end
	end
end

# --- Ruby 1.8 byte semantics for Essentials' FileInputMixin readers (see binding source fixups) + one-shot
#     diagnostics of where a String "byte" came from.
module SW2Diag
	def self.byte(io, v)
		return v unless v.is_a?(String)
		unless @logged
			@logged = true
			begin
				m = io.class.instance_method(:getc) rescue nil
				System.puts("[diag] #{io.class} each_byte yielded a String; getc owner=#{m && m.owner} " 					"src=#{m && m.source_location.inspect} ancestors=#{io.class.ancestors.first(6).inspect}")
			rescue StandardError
			end
		end
		v.ord
	end
end

# --- Quick Menu "Open Keyboard" helpers (used by switch_controls.rb)
module SwitchControls
	# Input.text_input reports SDL's text-input state, which stays off on Switch (the system keyboard is
	# shown instead), so track what the game last requested.
	def self.text_input_active?
		return Input.sw2_text_wanted? if Input.respond_to?(:sw2_text_wanted?)
		Input.respond_to?(:text_input) && Input.text_input ? true : false
	rescue StandardError
		false
	end

	def self.reopen_keyboard
		Input.text_input = false
		Input.text_input = true
	rescue StandardError
	end
end

if defined?(Input) && Input.respond_to?(:text_input=)
	SW2_INPUT_C = Input::C # games redefine the constant
	class << Input
		alias_method :__sw2_set_text_input, :text_input=
		def text_input=(v)
			@sw2_text_wanted = v ? true : false
			@sw2_text_got = false
			@sw2_text_kept = nil
			@sw2_text_frame = Graphics.frame_count
			__sw2_set_text_input(v)
		end
		def sw2_text_wanted?
			@sw2_text_wanted ? true : false
		end

		# SDL's own state stays off with the system keyboard. Pokemon Insurgence switches text input on again
		# in every frame it reads as off, which opened the keyboard over and over: answer what was requested.
		# If the keyboard was closed without any text, A makes it read as off once, so such a game reopens it.
		if method_defined?(:text_input) && method_defined?(:gets) && method_defined?(:trigger?)
			alias_method :__sw2_text_gets, :gets
			alias_method :__sw2_text_trigger?, :trigger?
			def text_input
				return false unless @sw2_text_wanted
				return true if @sw2_text_got || (Graphics.frame_count - @sw2_text_frame).between?(0, 20)
				return true unless __sw2_text_trigger?(SW2_INPUT_C)
				text = __sw2_text_gets.to_s
				return false if text.empty?
				@sw2_text_kept = text
				@sw2_text_got = true
			end
			def gets
				text = __sw2_text_gets
				if @sw2_text_kept
					text = @sw2_text_kept + text.to_s
					@sw2_text_kept = nil
				end
				@sw2_text_got = true unless text.nil? || text.empty?
				text
			end
		end
	end
end

# --- Ruby 1.8 shims that alias String#getbyte/setbyte/bytesize to []/[]=/size (Bitmap Export by Zeus81,
#     used in Pokemon Uranium) replace Ruby 3's native byte methods with character ones: getbyte then returns
#     Strings and setbyte(i, Integer) raises. They were only fillers for Ruby 1.8.6, which lacked the native
#     methods, so keep the native ones whenever a script aliases them to something else.
module SW2StringGuard
	NATIVE = {}
	%i[getbyte setbyte bytesize].each { |m| NATIVE[m] = String.instance_method(m) if String.method_defined?(m) }
end
class String
	class << self
		alias_method :__sw2_string_method_added, :method_added
		def method_added(m)
			__sw2_string_method_added(m)
			native = SW2StringGuard::NATIVE[m]
			return if native.nil? || @sw2_restoring
			cur = instance_method(m)
			return if cur.original_name == m && cur.source_location.nil?
			@sw2_restoring = true
			begin
				define_method(m, native)
				System.puts("[rgss18] kept native String##{m} (ignored Ruby 1.8 shim -> #{cur.original_name})") rescue nil
			ensure
				@sw2_restoring = false
			end
		end
	end
end

# --- RPG Maker XP has no Graphics.resize_screen: Pokemon Essentials XP games (Pokemon Uranium, 512x384)
#     ran on a patched RGSS player whose window was DEFAULTSCREENWIDTH x DEFAULTSCREENHEIGHT, so the game
#     draws only into the top-left corner of the 640x480 screen. The script loader calls check right after
#     the script that declares the size (binding-mri.cpp), switching mkxp-z to it unless already resized.
unless defined?(::RGSS_VERSION)
	module SW2EssentialsResolution
		NATIVE_RESIZE = Graphics.method(:resize_screen)
		NATIVE_WIDTH = Graphics.method(:width)
		NATIVE_HEIGHT = Graphics.method(:height)
		@checked = false
		def self.check
			return if @checked
			@checked = true
			return unless Object.const_defined?(:DEFAULTSCREENWIDTH) && Object.const_defined?(:DEFAULTSCREENHEIGHT)
			w = ::DEFAULTSCREENWIDTH.to_i
			h = ::DEFAULTSCREENHEIGHT.to_i
			return unless NATIVE_WIDTH.call == 640 && NATIVE_HEIGHT.call == 480
			return if w <= 0 || h <= 0 || w > 640 || h > 480 || (w == 640 && h == 480)
			System.puts("[screen] RPG Maker XP game declares #{w}x#{h}: resizing the screen") rescue nil
			NATIVE_RESIZE.call(w, h)
		rescue StandardError => e
			System.puts("[screen] resolution check failed: #{e.class}: #{e.message}") rescue nil
		end
	end
end

# --- Missing pictures. The engine shows an empty picture instead of stopping the game, but scripts also use
#     "load it and rescue the error" to find out whether a picture exists (Victor Engine's file_test: LISA: The
#     Joyful then walked with an empty "[wlk]" picture). Code that rescues the error gets the error.
module SW2MissingPicture
	EXTS = ["", ".png", ".jpg", ".jpeg", ".bmp", ".gif"].freeze
	CACHE = {}
	FOUND = {}
	UNDEF = Object.new.freeze

	# Names without an extension (the usual Bitmap.new("Graphics/Pictures/x")) try ".png" first: listed files are
	# answered from the folder scan, a miss asks the SD card
	EXTS_NO_EXT = [".png", "", ".jpg", ".jpeg", ".bmp", ".gif"].freeze

	def self.exists?(name)
		return true if FOUND[name]
		return true unless System.respond_to?(:file_exist?)
		exts = File.extname(name).empty? ? EXTS_NO_EXT : EXTS
		i = 0
		n = exts.length
		while i < n
			e = exts[i]
			if System.file_exist?(e.empty? ? name : (name + e))
				FOUND.clear if FOUND.size >= 4096
				FOUND[name.dup.freeze] = true
				return true
			end
			i += 1
		end
		false
	rescue StandardError
		true
	end

	def self.rescued?(locations)
		seen = 0
		(locations || []).each do |l|
			next if l.label == "new"
			break if l.label =~ /main/ || (seen += 1) > 4
			return true if rescues_at?(l.path.to_s, l.lineno)
		end
		false
	rescue StandardError
		false
	end

	def self.rescues_at?(path, lineno)
		key = "#{path}|#{lineno}"
		return CACHE[key] if CACHE.key?(key)
		CACHE[key] = scan(path, lineno)
	end

	def self.scan(path, lineno)
		return false unless path =~ /\A(\d+):/ && defined?($RGSS_SCRIPTS) && $RGSS_SCRIPTS
		src = ($RGSS_SCRIPTS[$1.to_i] || [])[3]
		return false unless src.is_a?(String)
		lines = src.dup.force_encoding(Encoding::BINARY).split("\n")
		at = lineno - 1
		return false unless lines[at]
		return true if lines[at].sub(/#.*/n, "") =~ /\S\s+rescue\b/n
		first = at
		first -= 1 while first > 0 && at - first < 80 && lines[first] !~ /\A\s*def\b/n
		return false unless lines[first] =~ /\A(\s*)def\b/n
		close = /\A#{Regexp.escape($1)}end\b/n
		last = at
		last += 1 while last < lines.length - 1 && last - at < 80 && lines[last] !~ close
		handler = (at..last).find { |i| lines[i] =~ /\A\s*rescue\b/n }
		# a "begin" in between: the rescue belongs to a later part
		handler = nil if handler && (at + 1...handler).any? { |i| lines[i] =~ /\A\s*begin\b/n }
		# a handler that reports the error would stop the game: the empty picture is better there
		!!handler && lines[handler..last].none? { |l| l =~ /\b(?:print|p|msgbox|msgbox_p|exit|raise|abort|retry)\b/n }
	end
end

class Bitmap
	alias_method :sw2_missing_initialize, :initialize
	def initialize(a = SW2MissingPicture::UNDEF, b = SW2MissingPicture::UNDEF, *rest)
		if b.equal?(SW2MissingPicture::UNDEF) && rest.empty?
			if a.equal?(SW2MissingPicture::UNDEF)
				return sw2_missing_initialize
			end
			if a.is_a?(String) && !SW2MissingPicture.exists?(a) &&
					SW2MissingPicture.rescued?(caller_locations(1, 10))
				raise Errno::ENOENT, a
			end
			return sw2_missing_initialize(a)
		end
		return sw2_missing_initialize(a, b) if rest.empty?
		sw2_missing_initialize(a, b, *rest)
	end
end

# --- Freebird's own player takes true/false here (Impostor Factory); mkxp-z wants a number.
if defined?(Graphics) && Graphics.respond_to?(:smooth_scaling=)
	class << Graphics
		[:smooth_scaling=, :bitmap_smooth_scaling=].each do |m|
			next unless method_defined?(m)
			old = :"sw2_number_#{m.to_s.chomp('=')}"
			alias_method old, m
			define_method(m) { |v| __send__(old, v == true ? 1 : (v ? v : 0)) }
		end
	end
end

# --- Functions only Freebird's own player has (Impostor Factory)
module Kernel
	unless method_defined?(:_mkxp_set_default_font_family) || private_method_defined?(:_mkxp_set_default_font_family)
		def _mkxp_set_default_font_family(name)
			name = name.first if name.is_a?(Array)
			System.default_font_family = name.to_s if name && System.respond_to?(:default_font_family=)
			nil
		rescue StandardError => e
			System.puts("[font] default family #{name.inspect}: #{e.message}")
			nil
		end

		def _mkxp_set_message_text_scale(*)
			nil
		end

		def _steam_achievement_unlock(*)
			nil
		end
	end
end

# --- A game that ends without an error leaves nothing in the log: say what ended it.
at_exit do
	begin
		err = $!
		if err.is_a?(SystemExit)
			System.puts("[exit] the game called exit: #{(err.backtrace || []).first(6).join('  <-  ')}")
		elsif err.nil?
			System.puts("[exit] the game's scripts ended normally (scene: #{$scene.class})")
		end
	rescue StandardError
	end
end

# --- Pokemon Essentials: tilesets stay loaded. Its RPG::Cache hands out refcounted bitmaps (BitmapWrapper) and frees
# a tileset as soon as the last user lets go: on every map change, and for every event with a tile graphic
# (RPG::Cache.tile loads the whole tileset, copies one tile and disposes it). Decoding an outdoor tileset again took
# ~0.1 s on the Switch, several times per map. The most recently used tilesets (KEEP) and autotiles (KEEP_AUTO;
# small, up to 7 per map, so they get their own budget and do not push the tilesets out) are marked never_dispose
# (Essentials' own flag); one pushed out is freed if nothing uses it any more. The game's
# load_bitmap / load_bitmap_path are wrapped once the game has defined them (checked on Graphics.update, so the
# order the game loads its scripts in does not matter); other games are not affected.
module SW2KeepTilesets
	KEEP = 12
	KEEP_AUTO = 64
	PATH_RE = %r{(?:\A|/)(tilesets|autotiles)/}i
	@kept = { "tilesets" => [], "autotiles" => [] }
	@frames = 0

	def self.note(path, bmp)
		return unless path.is_a?(String) && (m = PATH_RE.match(path))
		return unless bmp && bmp.respond_to?(:never_dispose=) && !bmp.disposed?
		list = @kept[m[1].downcase]
		limit = list.equal?(@kept["tilesets"]) ? KEEP : KEEP_AUTO
		if list.include?(bmp)
			list.delete(bmp)
			list << bmp
			return
		end
		return if bmp.never_dispose # pinned by the game itself (RPG::Cache.retain)
		bmp.never_dispose = true
		list << bmp
		release(list.shift) while list.size > limit
	rescue StandardError
	end

	def self.release(bmp)
		return unless bmp
		bmp.never_dispose = false
		if !bmp.disposed? && bmp.respond_to?(:refcount) && bmp.refcount <= 0
			Bitmap.instance_method(:dispose).bind(bmp).call
		end
	rescue StandardError
	end

	def self.ours?(m)
		(m.source_location || [""])[0].to_s.include?("win32_wrap")
	rescue StandardError
		true
	end

	# Wraps the cache's loaders when they are not ours yet (the game redefined them)
	def self.ensure_wrapped
		return unless defined?(RPG::Cache) && defined?(BitmapWrapper) && BitmapWrapper.method_defined?(:never_dispose=)
		cache = RPG::Cache
		if cache.respond_to?(:load_bitmap) && !ours?(cache.method(:load_bitmap))
			orig = cache.method(:load_bitmap)
			cache.define_singleton_method(:load_bitmap) do |*args|
				ret = orig.call(*args)
				path = args[1].is_a?(String) ? "#{args[0]}#{args[1]}" : args[0].to_s
				bmp = (ret && ret.respond_to?(:never_dispose=)) ? ret : (@cache[path] rescue nil)
				SW2KeepTilesets.note(path, bmp)
				ret
			end
		end
		if cache.respond_to?(:load_bitmap_path) && !ours?(cache.method(:load_bitmap_path))
			orig2 = cache.method(:load_bitmap_path)
			cache.define_singleton_method(:load_bitmap_path) do |path, hue = 0|
				ret = orig2.call(path, hue)
				bmp = (ret && ret.respond_to?(:never_dispose=)) ? ret : (@cache[path] rescue nil)
				SW2KeepTilesets.note(path, bmp)
				ret
			end
		end
	rescue StandardError => e
		System.puts("[cache] could not keep tilesets: #{e.class}: #{e.message}") rescue nil
	end

	def self.tick
		@frames += 1
		if @frames == 120
			# All game scripts have finished loading by frame 120; disable any unused boot TracePoints
			# so Ruby VM does not pay per-class-end tracing overhead during gameplay.
			[SW2_QUICKMENU_TRACE, SW2_HM7_TRACE, SW2_PAD_TRACE, SW2_TRAINER_TRACE].each do |tp|
				tp.disable if tp.enabled?
			end rescue nil
		end
		if @frames <= 5 || @frames % 60 == 1
			ensure_wrapped
			SW2FastTilemap.ensure_installed
			SW2FastCustomTilemap.ensure_installed
			SW2LocationSigns.ensure_installed
		end
	end
end

# --- Speed: Pokemon Essentials TilemapRenderer (pure Ruby, 663 TileSprites):
#     1) Fast-path refresh_tile_coordinates using C++ Sprite#sw2_set_pos(x, y) (1 C++ call instead of 2).
#     2) Fast-path refresh_tile_z for priority-0 ground tiles (~90% of tiles) when z is already 0.
#     3) Cache get_autotile_overrides(tileset_id, map_id) per weather state instead of recomputing 663x/refresh.
module SW2FastTilemap
	@installed = false

	def self.ensure_installed
		return if @installed
		return unless defined?(::TilemapRenderer)
		tr = ::TilemapRenderer
		return unless tr.method_defined?(:refresh_tile_z) && tr.method_defined?(:refresh_tile_coordinates)
		@installed = true

		if Sprite.method_defined?(:sw2_set_pos) && tr.const_defined?(:DISPLAY_TILE_WIDTH) && tr.const_defined?(:DISPLAY_TILE_HEIGHT)
			tw = tr::DISPLAY_TILE_WIDTH
			th = tr::DISPLAY_TILE_HEIGHT
			tr.class_eval do
				define_method(:refresh_tile_coordinates) do |tile, x, y|
					tile.sw2_set_pos((x * tw) - @pixel_offset_x, (y * th) - @pixel_offset_y)
				end
			end
		end

		if tr.const_defined?(:DISPLAY_TILE_HEIGHT)
			th = tr::DISPLAY_TILE_HEIGHT
			has_set_z = Sprite.method_defined?(:sw2_set_z_if_changed)
			ts_cls = tr.const_defined?(:TileSprite) ? tr::TileSprite : Sprite
			has_underwater = ts_cls.method_defined?(:underwater_tile)
			has_bridge = ts_cls.method_defined?(:bridge)
			tr.class_eval do
				define_method(:refresh_tile_z) do |tile, map, y, layer, tile_id|
					if has_underwater && tile.underwater_tile
						new_z = -5
					elsif has_bridge && tile.bridge && $PokemonGlobal && $PokemonGlobal.bridge > 0
						new_z = 0
					else
						priority = tile.priority
						new_z = (priority == 0) ? 0 : y * th + priority * 32 + 32
					end
					if has_set_z
						tile.sw2_set_z_if_changed(new_z)
					elsif tile.instance_variable_get(:@sw2_z) != new_z
						tile.instance_variable_set(:@sw2_z, new_z)
						tile.z = new_z
					end
				end
			end
		end

		if tr.method_defined?(:get_autotile_overrides)
			tr.class_eval do
				alias_method :__sw2_orig_get_autotile_overrides, :get_autotile_overrides
				def get_autotile_overrides(tileset_id, map_id)
					cache = (@sw2_at_ov_cache ||= {})
					if @sw2_at_ov_weather != @last_weather_type
						cache.clear
						@sw2_at_ov_weather = @last_weather_type
					end
					key = (tileset_id.to_i << 16) | (map_id.to_i & 0xFFFF)
					return cache[key] if cache.key?(key)
					cache[key] = __sw2_orig_get_autotile_overrides(tileset_id, map_id)
				end
			end
		end

		if tr.const_defined?(:TileSprite) && tr::TileSprite.method_defined?(:set_bitmap) &&
		   tr.const_defined?(:SOURCE_TILE_WIDTH) && tr.const_defined?(:SOURCE_TILE_HEIGHT) &&
		   tr.const_defined?(:ZOOM_X) && tr.const_defined?(:ZOOM_Y)
			sw = tr::SOURCE_TILE_WIDTH
			sh = tr::SOURCE_TILE_HEIGHT
			zx = tr::ZOOM_X.to_f
			zy = tr::ZOOM_Y.to_f
			has_set_tile = Sprite.method_defined?(:sw2_set_tile)
			tr::TileSprite.class_eval do
				if has_set_tile
					define_method(:set_bitmap) do |filename, tile_id, autotile, animated, priority, bitmap|
						self.sw2_set_tile(bitmap, sw, sh, zx, zy)
						@filename = filename
						@tile_id = tile_id
						@is_autotile = autotile
						@animated = animated
						@priority = priority
					end
				else
					define_method(:set_bitmap) do |filename, tile_id, autotile, animated, priority, bitmap|
						unless @sw2_bmp.equal?(bitmap)
							@sw2_bmp = bitmap
							self.bitmap = bitmap
						end
						self.src_rect.set(0, 0, sw, sh)
						unless @sw2_zoom_set
							@sw2_zoom_set = true
							self.zoom_x = zx
							self.zoom_y = zy
						end
						@filename = filename
						@tile_id = tile_id
						@is_autotile = autotile
						@animated = animated
						@priority = priority
					end
				end
			end
		end

		System.puts("[compat] TilemapRenderer fast-path enabled (native pos, z cache, autotile cache, zero-alloc TileSprite)") rescue nil
	rescue StandardError => e
		System.puts("[compat] TilemapRenderer fast-path skipped: #{e.class}: #{e.message}") rescue nil
	end
end

# --- Speed: Pokemon Reborn / Rejuvenation CustomTilemap (TilemapXP.rb):
#     addTile runs for every visible priority tile on every scroll frame, calling visible=, x=, y=,
#     tone=, color=, getRegularTile, and z= unconditionally (triggering C++ Tone/Color copies and
#     Z-list re-sorts even when unchanged). Cache tile_id/tileset/z on reused sprites and use
#     native Sprite#sw2_set_pos(x, y).
module SW2FastCustomTilemap
	@installed = false

	def self.ensure_installed
		return if @installed
		return unless defined?(::CustomTilemap) && defined?(::CustomTilemapSprite)
		ct = ::CustomTilemap
		return unless ct.method_defined?(:addTile) && ct.method_defined?(:getRegularTile) && ct.method_defined?(:getAutotile)
		@installed = true

		has_set_pos = Sprite.method_defined?(:sw2_set_pos)
		ct.class_eval do
			define_method(:addTile) do |tiles, count, xpos, ypos, id|
				is_reg = id >= 384
				if count >= tiles.length
					sprite = CustomTilemapSprite.new(@viewport)
					tiles.push(sprite, is_reg ? 0 : 1)
					sprite.tone = @tone
					sprite.color = @color
					sprite.visible = @visible
					if has_set_pos
						sprite.sw2_set_pos(xpos, ypos)
					else
						sprite.x = xpos
						sprite.y = ypos
					end
					if is_reg
						getRegularTile(sprite, id)
						sprite.instance_variable_set(:@sw2_tid, id)
						sprite.instance_variable_set(:@sw2_ts, @tileset)
					else
						getAutotile(sprite, id)
						sprite.instance_variable_set(:@sw2_tid, nil)
					end
					prio = @priorities[id]
					sz = (!prio || prio == 0) ? 0 : ypos + prio * 32 + 32
					sprite.z = sz
					sprite.instance_variable_set(:@sw2_z, sz)
				else
					sprite = tiles[count]
					tiles[count + 1] = is_reg ? 0 : 1
					sprite.visible = @visible if sprite.visible != @visible
					prio = @priorities[id]
					sz = (!prio || prio == 0) ? 0 : ypos + prio * 32 + 32
					if sprite.respond_to?(:sw2_set_pos_z)
						sprite.sw2_set_pos_z(xpos, ypos, sz)
					else
						if has_set_pos
							sprite.sw2_set_pos(xpos, ypos)
						else
							sprite.x = xpos
							sprite.y = ypos
						end
						if sprite.instance_variable_get(:@sw2_z) != sz
							sprite.z = sz
							sprite.instance_variable_set(:@sw2_z, sz)
						end
					end
					if is_reg
						if sprite.instance_variable_get(:@sw2_tid) != id ||
						   !sprite.instance_variable_get(:@sw2_ts).equal?(@tileset)
							getRegularTile(sprite, id)
							sprite.instance_variable_set(:@sw2_tid, id)
							sprite.instance_variable_set(:@sw2_ts, @tileset)
						end
					else
						getAutotile(sprite, id)
						sprite.instance_variable_set(:@sw2_tid, nil)
					end
				end
				count + 2
			end
		end

		System.puts("[compat] CustomTilemap fast-path enabled (native pos, cached tile/z, zero redundant tone/color)") rescue nil
	rescue StandardError => e
		System.puts("[compat] CustomTilemap fast-path skipped: #{e.class}: #{e.message}") rescue nil
	end
end

# --- Speed: Pokemon Essentials map name sign (LocationWindow; this fork family only):
#     every map crossing built a new Window_AdvancedTextPokemon and drew the name three times
#     (new, resizeToFit, text=): 12-20 ms per crossing. The last MAX signs are kept hidden when the
#     game disposes them and shown again for the same name. Toward the game a kept window acts as
#     disposed (dispose / disposed?), so its own update / dispose logic is unchanged. A kept window
#     belongs to the sign that shows it (@sw2_owner): the game keeps old, closed signs in its sprite
#     list and still calls disposed? / update / dispose on them, so every other sign object sees the
#     window as gone and leaves it alone (else an old sign took over a reused window and closed it
#     at once: the sign of a map visited before never showed again). Kept only when
#     everything that changes the drawing is the same (name, screen size, frame / text skin / language
#     options), never for a sign whose text the game changed or one made in speech-bubble mode.
module SW2LocationSigns
	MAX = 8
	@installed = false
	@pool = [] # [key, window], oldest first

	def self.sys_key
		ps = $PokemonSystem
		return nil unless ps
		[:@frame, :@textskin, :@language, :@screensize].map { |iv| ps.instance_variable_get(iv) }
	rescue StandardError
		nil
	end

	def self.key_for(text)
		[text, Graphics.width, Graphics.height, sys_key]
	end

	def self.bubble_mode?
		(($PokemonTemp && $PokemonTemp.respond_to?(:speechbubble_bubble) && $PokemonTemp.speechbubble_bubble).to_i rescue 0) > 0
	end

	def self.take(key)
		idx = @pool.index { |k, _w| k == key }
		return nil unless idx
		@pool.delete_at(idx)[1]
	end

	# frees it for good (nil: our dispose / disposed? pass through to the game's)
	def self.really_dispose(win)
		win.instance_variable_set(:@sw2_released, nil)
		vp = win.viewport
		win.dispose
		vp.dispose if vp && !vp.disposed?
	rescue StandardError
	end

	def self.release(win)
		key = win.instance_variable_get(:@sw2_sign_key)
		if key.nil? || win.text != key[0] || key != key_for(key[0])
			really_dispose(win)
			return
		end
		# hide before marking it released: the game's visible= redraws nothing once disposed? is true
		win.visible = false
		win.instance_variable_set(:@sw2_released, true)
		win.instance_variable_set(:@sw2_owner, nil)
		@pool << [key, win]
		really_dispose(@pool.shift[1]) while @pool.size > MAX
	end

	# The game's window: its dispose hides it for reuse, disposed? reports true until reused
	def self.adopt(win, key, owner)
		win.instance_variable_set(:@sw2_sign_key, key)
		win.instance_variable_set(:@sw2_released, false)
		win.instance_variable_set(:@sw2_owner, owner)
		def win.dispose
			return super if @sw2_released.nil?
			return if @sw2_released
			SW2LocationSigns.release(self)
		end
		def win.disposed?
			@sw2_released ? true : super
		end
		win
	end

	def self.ensure_installed
		return if @installed
		return unless defined?(::LocationWindow) && defined?(::Window_AdvancedTextPokemon)
		lw = ::LocationWindow
		needed = %i[format_location_name set_close_automatically update dispose disposed?]
		return unless needed.all? { |m| lw.method_defined?(m) } && lw.instance_method(:initialize).arity == 1
		@installed = true
		lw.prepend(Module.new do
			def initialize(name)
				text = (format_location_name(name) rescue nil)
				if text.is_a?(String) && !SW2LocationSigns.bubble_mode?
					key = SW2LocationSigns.key_for(text)
					win = SW2LocationSigns.take(key)
					if win
						# same setup as the game's LocationWindow#initialize, without drawing the name again
						win.instance_variable_set(:@sw2_released, false)
						win.instance_variable_set(:@sw2_owner, self)
						win.x = 0
						win.y = -win.height
						win.visible = true
						@window = win
						@currentmap = $game_map.map_id
						@frames = 0
						@close_automatically = true
						return
					end
					super(name)
					SW2LocationSigns.adopt(@window, key, self) if @window && @window.text == text
					return
				end
				super(name)
			end

			# an older sign object whose window was kept and now shows another sign: gone, and hands off
			def sw2_stale?
				w = @window
				w && w.instance_variable_defined?(:@sw2_owner) && !w.instance_variable_get(:@sw2_owner).equal?(self)
			end

			def disposed?
				sw2_stale? ? true : super
			end

			def update
				super unless sw2_stale?
			end

			def dispose
				super unless sw2_stale?
			end

			def text=(value)
				super unless sw2_stale?
			end
		end)
		System.puts("[compat] map name signs are kept and shown again without redrawing") rescue nil
	rescue StandardError => e
		System.puts("[compat] map name sign reuse skipped: #{e.class}: #{e.message}") rescue nil
	end
end

class << Graphics
	alias_method :sw2_keep_tilesets_update, :update
	def update(*a)
		SW2KeepTilesets.tick
		sw2_keep_tilesets_update(*a)
	end
end
