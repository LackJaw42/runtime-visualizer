"""A shared callee, mutual recursion and a self-loop in one trace."""
from time import sleep


def log(message):
    sleep(.12)
    print(message)


def even(n):
    log(f"even({n})")
    return n == 0 or odd(n - 1)


def odd(n):
    log(f"odd({n})")
    return n != 0 and even(n - 1)


def factorial(n):
    sleep(.08)
    return n * factorial(n - 1) if n > 1 else 1


def calculate(n):
    if even(n):
        return factorial(n)
    return 0


print(calculate(6))
