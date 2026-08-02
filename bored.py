import time
import math

# Try using gmpy2 for fast large number to string conversion
try:
    import gmpy2
    HAS_GMPY2 = True
except ImportError:
    HAS_GMPY2 = False
    print("Note: gmpy2 not installed. Using fallback method.")
    print("Install with: pip3 install gmpy2")

# Target the 50th Mersenne Exponent directly
# The 50th known Mersenne prime exponent is p = 74207281
p = 74207281

print("Calculating the 50th perfect number... Please wait.")
start_time = time.time()

# 1. Estimate digits mathematically using logarithms to avoid string conversion
# log10(2^(2p-1)) = (2p - 1) * log10(2)
total_digits = int((2 * p - 1) * math.log10(2)) + 1
print(f"-> Math check: The 50th perfect number has exactly {total_digits:,} digits.")

# 2. Perform the large exponent math (this takes several seconds of raw CPU)
mersenne_prime = (2 ** p) - 1
perfect_number = (2 ** (p - 1)) * mersenne_prime

calc_time = time.time() - start_time
print(f"-> Math completed in {calc_time:.2f} seconds!")

# 3. Write using the fastest available method
print("-> Writing to 'perfect_50.txt'... DO NOT OPEN IN A BASIC TEXT EDITOR.")
write_start = time.time()

if HAS_GMPY2:
    # gmpy2 can convert large integers to strings much faster
    with open("perfect_50.txt", "w") as f:
        f.write(gmpy2.mpz(perfect_number).digits())
else:
    # Fallback: Use str() but warn it will be slow
    print("-> WARNING: Without gmpy2, this will take several minutes...")
    with open("perfect_50.txt", "w") as f:
        f.write(str(perfect_number))

write_time = time.time() - write_start
print(f"-> Done! Saved to file in {write_time:.2f} seconds.")
print(f"Total time elapsed: {time.time() - start_time:.2f} seconds.")
