# loading_screen.rb  [switch2-loading-screen-v2]
# mkxp-z only presents a frame on Graphics.update, so the screen stays black while a game's scripts
# load, which takes a long time for big games (Pokemon Essentials with many plugins). Show the same
# loading screen as the SW2RPGMGL MV/MZ engines, and let the script loader (binding-mri.cpp) advance
# its progress bar with SW2Loading.step while the game's scripts are evaluated.
#
# Each frame is drawn at 1280x720 so it fills the 16:9 display like the MV/MZ screen; the game's own
# resolution is restored right after the frame is presented, before the next game script runs.
#
# The sprite is only visible while this screen presents a frame, so a game that draws (or freezes the
# screen) during loading never sees it; the last frame stays on screen until the game shows its own.

module SW2Loading
	BG = Color.new(13, 16, 24)
	TITLE = Color.new(241, 245, 255)
	ACCENT = Color.new(108, 140, 255)
	BAR_BG = Color.new(30, 38, 56)
	BAR = Color.new(92, 124, 250)
	TEXT = Color.new(255, 255, 255)
	DETAIL = Color.new(168, 181, 209)
	HINT = Color.new(115, 128, 158)
	MIN_INTERVAL = 0.25 # seconds between frames: each Graphics.update waits for the next frame
	ENGINES = { 1 => "RPG Maker XP", 2 => "RPG Maker VX", 3 => "RPG Maker VX Ace" }

	@sprite = nil
	@last = nil
	@done = false
	@latin_font_checked = false
	@latin_font_name = nil
	@update = Graphics.method(:update)
	@freeze = Graphics.method(:freeze)
	@transition = Graphics.method(:transition)
	# Native methods, saved before game scripts can override them (Pokemon Essentials: Graphics.width)
	@width = Graphics.method(:width)
	@height = Graphics.method(:height)
	@resize = Graphics.method(:resize_screen)
	W, H = 1280, 720
	FONT_SCALE = 1.25
	LATIN_FONT = "Liberation Sans"
	LATIN_TEXT = /\A[\u0000-ɏ -⁯]*\z/

	def self.latin_font
		unless @latin_font_checked
			@latin_font_checked = true
			has_lib = (defined?(Font) && Font.respond_to?(:exist?) && Font.exist?(LATIN_FONT)) rescue false
			@latin_font_name = has_lib ? LATIN_FONT : Font.default_name
		end
		@latin_font_name || Font.default_name
	end

	def self.now
		Process.clock_gettime(Process::CLOCK_MONOTONIC)
	end

	def self.clip(text, max)
		text = text.to_s
		text.length > max ? text[0, max - 1] + "…" : text
	end

	# + while loading: back to the game list (like the Quick Menu's Return to Game Select)
	def self.check_cancel
		return if @done
		return unless Input.respond_to?(:sw2_phys_press?) && Input.sw2_phys_press?("Plus")
		@done = true
		System.puts("[loading_screen] + pressed: back to the game list") rescue nil
		# the script loader (binding-mri.cpp) runs the next script as `raise SystemExit` (an exit raised
		# here would be swallowed by its rb_eval_string_protect)
		$__sw2_cancel_load = true
	end

	def self.engine_name(rgss)
		ENGINES[rgss] || (defined?(::RGSS_VERSION) ? ENGINES[3] : "RPG Maker XP / VX")
	end

	def self.draw(progress, status, detail = "", rgss = nil)
		w, h = W, H
		ow, oh = @width.call, @height.call
		if @sprite.nil? || @sprite.disposed?
			@sprite = Sprite.new
			@sprite.bitmap = Bitmap.new(w, h)
			@sprite.z = 0x7fffffff
		end
		b = @sprite.bitmap
		s = h / 720.0 # the MV/MZ layout is 1280x720
		px = lambda { |v| (v * s).round }
		margin = px.call(72)
		tw = w - margin * 2
		b.fill_rect(b.rect, BG)
		b.font.bold = false
		b.font.italic = false
		b.font.outline = false if b.font.respond_to?(:outline=)
		b.font.shadow = false if b.font.respond_to?(:shadow=)
		# Same sizes and top positions as the MV/MZ canvas text (textBaseline top); mkxp-z fonts render
		# smaller than canvas px sizes, hence FONT_SCALE. Liberation Sans (built into mkxp-z) for Latin
		# text; the game's default font otherwise, which usually covers its own language.
		text = lambda do |top, size, color, str|
			str = str.to_s
			fs = [px.call(size * FONT_SCALE), 9].max
			b.font.name = str.match?(LATIN_TEXT) ? latin_font : Font.default_name
			b.font.size = fs
			b.font.color = color
			b.draw_text(margin, px.call(top) - (fs * 0.12).round, tw, (fs * 1.3).round, str)
		end

		title = System.game_title.to_s
		title = "Loading..." if title.empty?
		text.call(76, 40, TITLE, clip(title, 36))
		text.call(130, 20, ACCENT, "SW2RPGMGL  •  #{engine_name(rgss)} (mkxp-z)")

		bar_w = tw
		bar_h = [px.call(18), 4].max
		bar_y = px.call(204)
		b.fill_rect(margin, bar_y, bar_w, bar_h, BAR_BG)
		fill = (bar_w * [[progress.to_f, 0.0].max, 1.0].min).round
		b.fill_rect(margin, bar_y, fill, bar_h, BAR) if fill > 0

		text.call(242, 24, TEXT, status)
		text.call(288, 18, DETAIL, clip(detail, 90)) unless detail.to_s.empty?
		text.call(720 - 54, 16, HINT, "+ : Cancel   \u2022   Hold Minus (-) in-game for the Quick Menu")

		was_frozen = Graphics.respond_to?(:sw2_frozen?) && Graphics.sw2_frozen?
		@transition.call(0) if was_frozen
		@resize.call(w, h) if ow != w || oh != h
		begin
			@sprite.visible = true
			@update.call
		ensure
			@sprite.visible = false
			@resize.call(ow, oh) if ow != w || oh != h
			@freeze.call if was_frozen
		end
		@last = now
		check_cancel
	rescue StandardError => e
		System.puts("[loading_screen] #{e.class}: #{e.message}") rescue nil
	end

	# Called by the script loader before each game script is evaluated.
	def self.step(index, count, name, rgss)
		return if @done || count <= 0
		check_cancel
		clean_name = name.to_s.dup.force_encoding(Encoding::UTF_8).scrub("?")
		if index >= count - 1 || clean_name.strip.casecmp("main") == 0
			check_rtp(rgss)
			draw(1.0, "Starting #{clip(System.game_title, 40)}…", "", rgss)
			finish
			return
		end
		return if @last && now - @last < MIN_INTERVAL
		draw(0.05 + 0.9 * index / count, "Loading game scripts (#{index + 1}/#{count})…", clean_name, rgss)
	end

	def self.finish
		@done = true
		return unless @sprite
		@sprite.bitmap.dispose if !@sprite.disposed? && @sprite.bitmap
		@sprite.dispose unless @sprite.disposed?
		@sprite = nil
	rescue StandardError
		@sprite = nil
	end
end

# A game script stopped with an error (binding-mri.cpp showExc; the PC shows a message box, the Switch has
# none). A file missing from Graphics/, Audio/ or Fonts/ in a game that uses the RTP gets a note where to
# copy the RTP; anything else shows the error. Waits for A or B, then the engine returns to the game list.
module SW2Loading
	ERROR = Color.new(255, 140, 150)
	RTP_INFO = {
		3 => ["RPG Maker VX Ace", "RPGVXAce"],
		2 => ["RPG Maker VX", "rtp-vx"],
		1 => ["RPG Maker XP", "rtp-xp"],
	}

	def self.game_uses_rtp?
		ini = File.binread("Game.ini") rescue ""
		ini.each_line.any? { |l| l =~ /\A\s*RTP\d?\s*=\s*\S/i }
	end

	def self.missing_game_file(cls, msg)
		return nil unless cls.to_s =~ /ENOENT|NoFile/i || msg.to_s =~ /no such file|unable to find|not found/i
		m = msg.to_s.match(%r{((?:Graphics|Audio|Fonts)[/\\][^\s:"']+)}i)
		m && m[1]
	end

	# A real button press (the game's button map can change what Input reports)
	def self.phys_pressed(prev)
		%w[A B].each do |n|
			down = Input.respond_to?(:sw2_phys_press?) ? Input.sw2_phys_press?(n) :
				(Input.update; Input.press?(n == "A" ? Input::C : Input::B))
			return n if down && !prev[n]
			prev[n] = down
		end
		nil
	end

	# Full screen message in the loading screen's look; waits for A or B and returns "A" / "B"
	def self.notice(title, lines, hint, rgss)
		w, h = W, H
		@resize.call(w, h) rescue nil
		Graphics.transition(0) if Graphics.respond_to?(:sw2_frozen?) && Graphics.sw2_frozen?
		sprite = Sprite.new
		sprite.bitmap = Bitmap.new(w, h)
		sprite.z = 0x7fffffff
		b = sprite.bitmap
		margin = 72
		b.fill_rect(b.rect, BG)
		put = lambda do |top, size, color, str|
			str = str.to_s
			fs = (size * FONT_SCALE).round
			b.font.name = str.match?(LATIN_TEXT) ? latin_font : Font.default_name
			b.font.size = fs
			b.font.color = color
			b.font.bold = false
			b.draw_text(margin, top - (fs * 0.12).round, w - margin * 2, (fs * 1.3).round, str)
		end
		put.call(76, 40, TITLE, clip(System.game_title.to_s, 36))
		put.call(130, 20, ACCENT, "SW2RPGMGL  \u2022  #{engine_name(rgss)} (mkxp-z)")
		put.call(200, 30, ERROR, title)
		lines.each_with_index { |(c, t), i| put.call(262 + i * 40, 20, c, t) unless t.to_s.empty? }
		put.call(720 - 54, 16, HINT, hint)
		started = now
		prev = { "A" => true, "B" => true } # a button still held from before is not a press
		pressed = nil
		loop do
			@update.call
			pressed = phys_pressed(prev)
			break if pressed && now - started > 0.4
		end
		sprite.bitmap.dispose
		sprite.dispose
		pressed
	end

	RTP_PROBES = ["Graphics/System/Window.png", "Graphics/System/IconSet.png", "Audio/SE/Cursor1.ogg",
				  "Audio/SE/Decision1.ogg"]

	# Before the game starts: a VX Ace game made for the RTP, without it on the SD card (several standard
	# RTP files missing) gets a note; A plays anyway (with missing pictures and sounds), B goes back.
	def self.check_rtp(rgss)
		return unless rgss == 3 && game_uses_rtp? && System.respond_to?(:file_exist?)
		missing = RTP_PROBES.reject { |f| System.file_exist?(f) rescue true }
		return if missing.size < 2
		System.puts("[rtp] the game uses the RTP, missing: #{missing.join(", ")}") rescue nil
		info = RTP_INFO[3]
		choice = notice("#{info[0]} RTP missing", [
			[TEXT, "This game uses graphics, sounds or fonts from the free #{info[0]} RTP."],
			[TEXT, "Copy the RTP's Audio, Fonts and Graphics folders to"],
			[ACCENT, "switch/SW2RPGMGL/#{info[1]}/ on the SD card, then start the game again."],
			[DETAIL, "Free download on a PC: rpgmakerweb.com/run-time-package"],
			[DETAIL, "Without it, pictures, sounds and the font are missing."],
		], "A: Play anyway   \u2022   B: Back to the game list", rgss)
		$__sw2_cancel_load = true if choice == "B"
	rescue StandardError => e
		System.puts("[rtp] #{e.class}: #{e.message}") rescue nil
	end

	def self.show_error(cls, msg, file, line, rgss = 3)
		@done = true
		missing = missing_game_file(cls, msg)
		info = RTP_INFO[rgss] || RTP_INFO[3]
		if missing && game_uses_rtp?
			title = "#{info[0]} RTP missing"
			lines = [
				[TEXT, "This game uses graphics, sounds or fonts from the free #{info[0]} RTP."],
				[TEXT, "Copy the RTP's Audio, Fonts and Graphics folders to"],
				[ACCENT, "switch/SW2RPGMGL/#{info[1]}/ on the SD card, then start the game again."],
				[DETAIL, "Free download on a PC: rpgmakerweb.com/run-time-package"],
				[DETAIL, "Missing: #{clip(missing, 80)}"],
			]
		elsif missing
			title = "A game file is missing"
			lines = [
				[TEXT, "The game could not find #{clip(missing, 70)}."],
				[TEXT, "Copy the game folder to the SD card again (all files)."],
			]
		else
			title = "The game stopped with an error"
			text = msg.to_s.dup.force_encoding(Encoding::UTF_8).scrub("?").gsub(/\s+/, " ")
			lines = [
				[TEXT, clip("Script '#{file}' line #{line}: #{cls}", 90)],
				[DETAIL, clip(text, 90)],
				[DETAIL, clip(text[89..] || "", 90)],
			]
		end
		lines << [HINT, "Details: switch/SW2RPGMGL/log/mkxpz.log"]
		System.puts("[error-screen] #{title}") rescue nil
		notice(title, lines, "Press A or B to return to the game list", rgss)
	rescue StandardError => e
		System.puts("[error-screen] #{e.class}: #{e.message}") rescue nil
	end
end

# The game folder scan runs after this first frame (it took seconds of black screen in big games before)
if Graphics.respond_to?(:sw2_scan_game_files)
	SW2Loading.draw(0.02, "Scanning game files…")
	Graphics.sw2_scan_game_files
	SW2Loading.draw(0.04, "Loading game scripts…")
else
	SW2Loading.draw(0.02, "Loading game scripts…")
end
