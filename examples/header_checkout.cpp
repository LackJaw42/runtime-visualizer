#include <iostream>
#include "runtime_visualizer.hpp"

int subtotal(int price, int quantity) {
    RV_TRACE_FN("subtotal", {{"price", rv::preview(price)}, {"quantity", rv::preview(quantity)}});
    return __rv_span.set_result(price * quantity);
}

struct Cart {
    int total = 0;
    int add(int price) {
        RV_TRACE_METHOD("Cart", "add", {{"price", rv::preview(price)}, {"this.total", rv::preview(total)}});
        total += subtotal(price, 2);
        __rv_span.after("this.total", total);
        return __rv_span.set_result(total);
    }
};

int main() {
    RV_TRACE();
    Cart cart;
    for (int price : {12, 8, 20}) {
        std::cout << cart.add(price) << '\n';
    }
}
