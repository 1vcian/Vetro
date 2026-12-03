#!/bin/bash
# VM side: Q1 functional probes, parallel and in turns.
cd ~/vetro-test/Vetro-hotplug
export VETRO_CHROME=$(command -v google-chrome)
O=~/hotplug-out; mkdir -p $O
for v in 4c 4c-turns; do
  ( for i in $(seq 1 60); do top -b -H -n 1 -d 1 -w 200 | grep -iE 'worker|chrome' | head -12 | sed "s/^/$(date +%T) /"; sleep 5; done ) > $O/q1-$v-threads.log 2>&1 &
  mon=$!
  flock ~/vm-measure.lock tools/aosp/hotplug-path.sh $v $O/q1-$v --probe tools/aosp/hotplug/probe.txt --probe-only > $O/q1-$v.log 2>&1
  kill $mon 2>/dev/null
done
echo DONE > $O/q1.done
