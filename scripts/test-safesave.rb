# Safe saves of the VX Ace / VX / XP engine: ruby scripts/test-safesave.rb
require 'tmpdir'
src = File.read(File.join(__dir__, "mkxpz", "preload-compat-v2.rb"), encoding: "UTF-8").gsub("\r\n", "\n")
pf = src[/^module SW2PathFix.*?^end\n/m] or abort "no pathfix"
ss = src[/^unless defined\?\(::SW2SafeSave\).*?^end\n/m] or abort "no safesave"
Dir.mktmpdir do |d|
  Dir.chdir(d)
  # the engine's own save_data
  module Kernel
    def save_data(obj, name); f = File.new(name, "wb"); Marshal.dump(obj, f); f.close; nil; end
    module_function :save_data
  end
  eval pf; eval ss
  def save_ret(n, v); File.open(n, "wb") { |f| Marshal.dump(v, f); return true }; end
  def save_brk(n, v); File.open(n, "wb") { |f| Marshal.dump(v, f); break }; end
  def save_thr(n, v); catch(:x) { File.open(n, "wb") { |f| Marshal.dump(v, f); throw :x } }; end
  def save_plain(n, v); File.open(n, "wb") { |f| Marshal.dump(v, f) }; end
  def save_next(n, v); File.open(n, "wb") { |f| Marshal.dump(v, f); next }; end
  def save_err(n); File.open(n, "wb") { |f| f.write("xx"); raise "boom" }; end
  def save_exit(n, v); begin; File.open(n, "wb") { |f| Marshal.dump(v, f); exit }; rescue SystemExit; end; end
  %w[plain ret brk thr next exit].each_with_index do |k, i|
    n = "Save0#{i}.rvdata2"; save_plain(n, "old")
    send("save_#{k}", n, "new")
    got = File.open(n, "rb") { |f| Marshal.load(f) }
    left = Dir.entries(".").grep(/sw2/)
    abort "FAIL #{k}: #{got} #{left}" unless got == "new" && left.empty?
  end
  save_plain("Save9.rvdata2", "old")
  raised = (save_err("Save9.rvdata2"); false) rescue true
  kept = File.open("Save9.rvdata2", "rb") { |f| Marshal.load(f) }
  abort "FAIL error: raised=#{raised} kept=#{kept}" unless raised && kept == "old"
  File.write("Save8.rvdata2", "a"); File.binwrite("Save8.rvdata2", "bc")
  abort "FAIL write" unless File.binread("Save8.rvdata2") == "bc"
  # power lost between the two renames
  File.rename("Save9.rvdata2", "Save9.rvdata2.sw2bak"); File.binwrite("x.sw2tmp", "half")
  SW2SafeSave.recover_tree(Dir.pwd)
  abort "FAIL recovery" unless File.file?("Save9.rvdata2") && Dir.entries(".").grep(/sw2/).empty?
  load_it = proc { |n| File.open(n, "rb") { |f| Marshal.load(f) } }
  clean = proc { Dir.entries(".").grep(/sw2/).empty? }

  # RPG Maker XP: open, write, close
  %w[open new kernel].each do |how|
    n = "Xp_#{how}.rxdata"
    2.times do |i|
      f = case how when "open" then File.open(n, "wb") when "new" then File.new(n, "wb") else open(n, "wb") end
      abort "FAIL #{how}: the old save must be kept while writing" if i == 1 && !File.file?("#{n}.sw2old")
      Marshal.dump(i, f)
      f.close
    end
    abort "FAIL #{how}" unless load_it.call(n) == 1 && clean.call
  end
  # power lost before the file was closed
  f = File.open("Xp_open.rxdata", "wb"); f.write("xx"); f.flush
  SW2SafeSave.recover_tree(Dir.pwd)
  abort "FAIL interrupted: #{Dir.entries('.')}" unless load_it.call("Xp_open.rxdata") == 1
  f.close; File.delete("Xp_open.rxdata.sw2part")
  # a game that never closes the file
  def never_closed; File.open("Xp_open.rxdata", "wb").write(Marshal.dump("kept")); nil; end
  never_closed; "x" * 100_000; 5.times { GC.start }
  abort "FAIL never closed" unless load_it.call("Xp_open.rxdata") == "kept" && clean.call

  # save_data
  save_data("one", "Game.rxdata"); save_data("two", "Game.rxdata")
  abort "FAIL save_data" unless load_it.call("Game.rxdata") == "two" && clean.call
  (save_data(proc {}, "Game.rxdata"); abort "FAIL save_data error") rescue nil
  abort "FAIL save_data keeps the old save" unless load_it.call("Game.rxdata") == "two" && clean.call
end
puts "safe saves OK"
