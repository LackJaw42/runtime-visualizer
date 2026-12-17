#include <iostream>

int subtotal(int price, int quantity) {
    return price * quantity;
}

struct Cart {
    int total = 0;
    int add(int price) {
        total += subtotal(price, 2);
        return total;
    }
};

int main() {
    Cart cart;
    for (int price : {12, 8, 20}) {
        std::cout << cart.add(price) << '\n';
    }
}
