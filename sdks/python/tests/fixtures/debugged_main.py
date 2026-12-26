"""Takes orders until its time is up; with a second argument also in a forked process."""

import os
import sys
import time

from debugged import Order, checkout

end = time.time() + float(sys.argv[1])
child = os.fork() if len(sys.argv) > 2 else -1
order = 0
while time.time() < end:
    order += 1
    checkout(Order(order, [("tea", 10), ("cup", 20)]))
    time.sleep(0.05)
if child > 0:
    os.waitpid(child, 0)
